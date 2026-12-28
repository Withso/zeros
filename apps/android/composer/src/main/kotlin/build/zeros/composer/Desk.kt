package build.zeros.composer

import build.zeros.composer.intake.Intake
import build.zeros.composer.intake.IntakeRules
import build.zeros.core.WorkspaceAddress
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.AgentChoices
import build.zeros.core.composer.ChatContext
import build.zeros.core.composer.ChatTools
import build.zeros.core.composer.ComposerLink
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Drafts
import build.zeros.core.composer.OfferedAgents
import build.zeros.core.composer.SendState
import build.zeros.core.composer.SuggestionPlace
import build.zeros.core.composer.Suggestions
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Uploads
import build.zeros.core.composer.Words
import build.zeros.core.composer.sendState
import build.zeros.core.composer.updated
import build.zeros.core.link.LinkState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.time.Clock

/** The next message of a [chat], or the one that is being changed under the id [changed]. */
internal data class WaitingMessage(
    val chat: ChatAddress,
    val changed: String?,
)

internal class AgentOfChat(
    val tools: ChatTools,
    val context: ChatContext,
)

/** What the message fields of one workspace share. It lasts longer than each of them. */
internal class Desk(
    val link: ComposerLink,
    address: WorkspaceAddress,
    place: SuggestionPlace,
    drafts: Drafts,
    val choices: AgentChoices,
    val intake: Intake,
    val rules: IntakeRules,
    private val scope: CoroutineScope,
    private val clock: Clock,
) {
    val uploads = Uploads(link.workspaceId, link.link, intake::read, scope)
    val agents = OfferedAgents(link.workspaceId, scope, link::agentOptions)

    /** The app can learn more about the workspace while a chat is open. */
    val place = MutableStateFlow(place)

    private val agentsOfChats = mutableMapOf<Pair<String, String>, AgentOfChat>()
    private val waits = mutableMapOf<WaitingMessage, Job>()
    private val mutableWaiting = MutableStateFlow<Set<WaitingMessage>>(emptySet())

    /** They go as soon as their files are in the workspace. */
    val waiting: StateFlow<Set<WaitingMessage>> = mutableWaiting.asStateFlow()

    /**
     * The agent of a chat that has begun. How full a chat is, is said only once, so this listens as long as the
     * workspace is open.
     */
    fun agentOf(
        chat: ChatAddress,
        agent: String,
    ): AgentOfChat =
        agentsOfChats.getOrPut(chat.chatId to agent) {
            val context = ChatContext(link.link, chat.chatId, agent)
            scope.launch { context.follow() }
            AgentOfChat(ChatTools(link.link, chat, agent, scope), context)
        }

    fun suggestions(scope: CoroutineScope): Suggestions = Suggestions(place.value, link, scope, clock)

    fun waitFor(
        message: WaitingMessage,
        draft: OpenDraft,
        tapped: Draft,
        /** The files need the workspace to run. */
        startWorkspace: () -> Unit,
        onReady: (Draft, Words) -> Unit,
    ) {
        stopWaiting(message)
        mutableWaiting.update { it + message }
        waits[message] =
            scope.launch {
                launch {
                    untilItStops(startWorkspace)
                    stopWaiting(message)
                }
                // Only the copies and uploads of the tiles present at Send may join the submission.
                var keptStart = true
                val ready =
                    draft
                        .all(message.changed)
                        .map snapshot@{ current ->
                            val tiles = current?.tiles?.associateBy { it.id } ?: return@snapshot null
                            // Once replaced, even an identical start belongs to the new sentence.
                            if (!current.words.startsWith(tapped.words)) keptStart = false
                            val completed =
                                tapped.tiles.map {
                                    val latest = tiles[it.id] ?: return@snapshot null
                                    // A comment can be updated in place while a file travels.
                                    if (it.state is TileState.Ready) it else latest
                                }
                            tapped.copy(tiles = completed)
                        }.first { it?.sendState != SendState.Waiting }
                stopWaiting(message)
                val now = draft.of(message.changed)?.words ?: return@launch
                if (ready != null) {
                    val left =
                        if (keptStart && now.startsWith(tapped.words)) {
                            now.copy(text = now.text.drop(tapped.words.text.length))
                        } else {
                            now
                        }
                    onReady(ready, left)
                }
            }
    }

    /**
     * One tap on Send starts a sleeping workspace once. If it stops after that, a person may have stopped it on another
     * device, which looks the same as falling asleep. So it stays stopped until the person taps again.
     */
    private suspend fun untilItStops(startWorkspace: () -> Unit) {
        val state = link.link.state
        if (state.first { it == LinkState.Open || it == LinkState.Asleep } == LinkState.Asleep) {
            startWorkspace()
            // The server lets the phone connect as soon as the workspace starts.
            state.first { it != LinkState.Asleep }
        }
        state.first { it == LinkState.Asleep }
    }

    fun stopWaiting(message: WaitingMessage) {
        mutableWaiting.update { it - message }
        waits.remove(message)?.cancel()
    }

    /** The files of a message that is being changed. It is not a draft, so nobody else uploads them. */
    fun change(draft: OpenDraft) {
        val asked = draft.changing.value?.asked ?: return
        val name = "change:${asked.id}"
        scope.launch {
            combine(draft.changing, uploads.states, intake.coming, ::Triple)
                .takeWhile { it.first != null && "change:${it.first?.asked?.id}" == name }
                .collect { (changing, states, coming) ->
                    val tiles = changing?.draft?.tiles.orEmpty()
                    uploads.keep(name, tiles.filter { it.id !in coming })
                    if (draft.now.updated(states) !== draft.now) draft.change { it.updated(states) }
                }
            uploads.keep(name, emptyList())
        }
    }

    init {
        scope.launch { drafts.upload(address, uploads, intake.coming) }
        scope.launch {
            // The person was told that it goes, so the files go up also after they left.
            waiting.map { it.isNotEmpty() }.distinctUntilChanged().collectLatest { if (it) link.stayOpen() }
        }
    }
}

private fun Words.startsWith(start: Words): Boolean =
    text.startsWith(start.text) && start.text.all { it !in Words.Marks || pills[it] == start.pills[it] }
