package build.zeros.core.composer

import build.zeros.core.link.LinkState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.time.Clock
import java.time.Duration

/** The list above the keyboard, and what it answers. */
public data class SuggestionMenu(
    val typed: Typed,
    val list: SuggestionList,
    /** Only commands and skills have tabs. */
    val tab: CommandTab?,
)

/** In the order of the Mac. */
public enum class CommandTab { All, Commands, Skills }

public sealed interface SuggestionList {
    public data object Loading : SuggestionList

    /** The best one is the last: it stands lowest, closest to the thumb. */
    public data class Rows(
        val rows: List<Suggestion>,
        /** The contents can change without the names changing. */
        val filesRevision: Long = 0,
        /** Matching requests from this branch stay on screen when the repository answers. */
        val branchCount: Int = 0,
    ) : SuggestionList

    public data object ConnectGithub : SuggestionList

    public data object NothingFound : SuggestionList

    /** The connection broke, or the workspace refused. A person can try again. */
    public data object Unreachable : SuggestionList

    /** Only starting the workspace helps. */
    public data object Asleep : SuggestionList
}

/** Read only while a reference in the message field is open. */
public sealed interface PillContents {
    public data class Folder(
        val path: String,
        val names: List<String>,
        val mayHaveMore: Boolean,
    ) : PillContents

    public data class Skill(
        val text: String,
    ) : PillContents

    public data object Asleep : PillContents

    public data object Missing : PillContents
}

/** The lists of one message field. Everything here runs on the one thread of [scope]. */
public class Suggestions(
    place: SuggestionPlace,
    private val source: SuggestionSource,
    private val scope: CoroutineScope,
    clock: Clock,
) {
    private val mutableMenu = MutableStateFlow<SuggestionMenu?>(null)

    /** Null while no list is open. */
    public val menu: StateFlow<SuggestionMenu?> = mutableMenu.asStateFlow()

    /** More can be known about it later. Then the lists are asked for again. */
    public var place: SuggestionPlace = place
        set(value) {
            if (field == value) return
            field = value
            filesRevision++
            known.clear()
            files.forget()
            skills.forget()
            branch.forget()
            repository.forget()
            ask()
            if (watching) preload()
        }

    /** The agent of this chat, whose commands and skills are listed. */
    public var agent: String = ""
        set(value) {
            if (field == value) return
            field = value
            found = emptyList()
            ask()
        }

    /** What the running agent said it knows, from [commandsFound]. */
    public var found: List<SlashCommand> = emptyList()
        set(value) {
            field = value
            show()
        }

    private val door = ListDoor()
    private var typed: Typed? = null
    private var tab = CommandTab.All

    /** Files that some answer named, for a first list while the next answer is on its way. */
    private val known = LinkedHashMap<String, PathEntry>()

    private var filesRevision = 0L
    private var watching = false

    public fun watchFiles(changes: Flow<Unit> = emptyFlow()) {
        watching = true
        scope.launch { source.state.collect { if (it == LinkState.Open) filesChanged() } }
        scope.launch { changes.collect { filesChanged() } }
    }

    internal fun filesChanged() {
        filesRevision++
        files.forget()
        known.clear()
        preload()
    }

    private fun preload() {
        if (source.state.value != LinkState.Open) return
        val query =
            typed
                ?.takeIf { it.sign == Sign.At }
                ?.query
                .orEmpty()
                .asPathQuery()
        files.want(query)
    }

    private class Paths(
        val entries: List<PathEntry>,
        val isWhole: Boolean,
    )

    private val files =
        Answers<String, Paths>(scope, clock, Duration.ofSeconds(2), ::received) { query ->
            val paths = place.files(source, query)
            Paths(paths.entries(), paths.size < SuggestionPlace.MOST_PATHS)
        }

    private fun received(query: String) {
        files[query].value?.let { learn(query, it.entries, it.isWhole) }
        show()
    }

    private val skills =
        Answers<String, List<SlashCommand>>(scope, clock, Duration.ofSeconds(10), { show() }) {
            place.skills(source, it)
        }
    private val repository =
        Answers<Unit, Pulls>(scope, clock, Duration.ofSeconds(30), { show() }) {
            place.repositoryPulls(source)
        }
    private val branch =
        Answers<Unit, Pulls>(scope, clock, Duration.ofSeconds(30), { show() }) {
            place.branchPulls(source)
        }

    init {
        scope.launch {
            source.state
                .map { it == LinkState.Asleep }
                .distinctUntilChanged()
                .drop(1)
                .collect { ask() }
        }
    }

    /** Looking at a pill never starts the workspace. */
    public suspend fun read(pill: Pill): PillContents {
        if (source.state.value == LinkState.Asleep) return PillContents.Asleep
        return try {
            withTimeoutOrNull(READ_WAIT) {
                when (pill) {
                    is Pill.Folder -> place.folder(source, pill)
                    is Pill.Skill -> place.skill(source, agent, pill)
                    else -> PillContents.Missing
                }
            } ?: PillContents.Missing
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            PillContents.Missing
        }
    }

    /** After every change of the words or the cursor. The first files can already be here. */
    public fun follow(edited: EditedWords) {
        val now =
            edited.words
                .takeIf { edited.start == edited.end }
                ?.typedAt(edited.start)
                // A number alone doesn't say which of several repositories it belongs to.
                ?.takeUnless { it.sign == Sign.Hash && place.repositories.isNotEmpty() }
        val before = typed
        typed = now.takeIf(door::admits)
        if (typed?.sign != before?.sign) tab = CommandTab.All
        if (typed == before) return
        ask()
    }

    /** A tap beside the list. The same word doesn't open it again. */
    public fun close() {
        typed?.let { door.close(it, byHand = true) }
        typed = null
        ask()
    }

    public fun show(tab: CommandTab) {
        this.tab = tab
        show()
    }

    public fun tryAgain(): Unit = ask()

    private fun leaveFiles() {
        files.leave()
        if (watching && files[""].value == null) preload()
    }

    private fun askForPulls() {
        branch.want(Unit)
        repository.want(Unit)
    }

    private fun ask() {
        val typed = typed
        when {
            typed == null -> leaveFiles()
            typed.sign == Sign.Hash -> askForPulls()
            source.state.value == LinkState.Asleep -> Unit
            typed.sign == Sign.At -> files.want(typed.query.asPathQuery())
            agent.isNotEmpty() -> skills.want(agent)
        }
        show()
    }

    private fun show() {
        val typed = typed
        val list = typed?.let(::list)
        // What was typed is plain words after all.
        val isOver = typed?.sign == Sign.At && typed.query.any { it.isWhitespace() } && list.isEmpty
        if (typed != null && isOver) {
            door.close(typed, byHand = false)
            this.typed = null
        }
        mutableMenu.value =
            if (typed == null || list == null || isOver) {
                null
            } else {
                SuggestionMenu(typed, list, tab.takeIf { typed.sign == Sign.Slash })
            }
    }

    private val SuggestionList?.isEmpty: Boolean
        get() = this !is SuggestionList.Rows && this != SuggestionList.Loading

    private fun list(typed: Typed): SuggestionList =
        when (typed.sign) {
            Sign.At -> {
                val answer = files[typed.query.asPathQuery()]
                val entries = answer.value?.entries ?: known.values
                rows(entries.ranked(typed.query).take(MOST_FILES).map { it.row(typed.query) }, answer)
            }

            Sign.Slash -> {
                val answer = skills[agent]
                val rows =
                    slashCommands(agent, answer.value.orEmpty(), found)
                        .filter {
                            tab == CommandTab.All ||
                                (it.kind == SlashCommand.Kind.Skill) == (tab == CommandTab.Skills)
                        }.matching(typed.query)
                        .map { it.row(agent, typed.query) }
                val isKnown = tab == CommandTab.Commands || agent.isEmpty()
                if (isKnown) rows(rows, KNOWN, false) else rows(rows, answer)
            }

            Sign.Hash -> {
                pullRows(typed.query)
            }
        }

    private fun pullRows(query: String): SuggestionList {
        val here = branch[Unit]
        val open = repository[Unit]
        val first = here.value ?: Pulls(emptyList())
        val matches = first.withRepository(open.value).mapNotNull { it.row(query) }
        if (matches.isNotEmpty()) {
            val numbers = first.items.mapTo(mutableSetOf()) { it.number }
            val count = matches.count { it.pill.number in numbers }
            return SuggestionList.Rows(matches.asReversed(), branchCount = count)
        }
        return when {
            first.disconnected || open.value?.disconnected == true -> SuggestionList.ConnectGithub
            here.hasFailed || open.hasFailed -> SuggestionList.Unreachable
            here.value == null || open.value == null -> SuggestionList.Loading
            else -> SuggestionList.NothingFound
        }
    }

    private fun rows(
        best: List<Suggestion>,
        answer: Answer<*>,
        needsWorkspace: Boolean = true,
    ): SuggestionList =
        when {
            best.isNotEmpty() -> {
                SuggestionList.Rows(
                    best.asReversed(),
                    if (typed?.sign ==
                        Sign.At
                    ) {
                        filesRevision
                    } else {
                        0
                    },
                )
            }

            needsWorkspace && source.state.value == LinkState.Asleep -> {
                SuggestionList.Asleep
            }

            answer.hasFailed -> {
                SuggestionList.Unreachable
            }

            answer.value != null -> {
                SuggestionList.NothingFound
            }

            else -> {
                SuggestionList.Loading
            }
        }

    private fun learn(
        query: String,
        entries: List<PathEntry>,
        isWhole: Boolean,
    ) {
        // A whole answer that leaves out a fitting file means the file is gone.
        if (isWhole) known.values.removeAll { it.match(query) != null }
        for (entry in entries) {
            known.remove(entry.path)
            known[entry.path] = entry
        }
        while (known.size > MOST_KNOWN) known.remove(known.keys.first())
    }

    private companion object {
        const val MOST_FILES = 8
        const val MOST_KNOWN = 2048

        /** Commands are known without asking. */
        val KNOWN = Answer(emptyList<SlashCommand>())
    }
}

private const val READ_WAIT = 10_000L
