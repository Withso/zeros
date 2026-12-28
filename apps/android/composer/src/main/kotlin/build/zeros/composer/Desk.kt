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
import build.zeros.core.composer.WaitingMessage
import build.zeros.core.composer.Words
import build.zeros.core.composer.sendState
import build.zeros.core.composer.updated
import build.zeros.core.link.LinkState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import java.time.Clock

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
    val waiting = drafts.waitingUploads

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
        session: ComposerSession,
        onReady: (Draft, Words) -> Unit,
    ) {
        val job =
            scope.launch(start = CoroutineStart.LAZY) {
                val owner = coroutineContext.job
                val needsWake = MutableStateFlow(false)
                val watching =
                    launch {
                        untilItStops {
                            // Only the queue can start a workspace against the saved stop count.
                            if (link.online == null) session.startWorkspace() else needsWake.value = true
                        }
                        owner.cancel()
                    }
                // Only the copies and uploads of the tiles present at Send may join the submission.
                var keptStart = true

                fun submit(ready: Draft) {
                    val now = draft.of(message.changed)?.words ?: return
                    val left =
                        if (keptStart && now.startsWith(tapped.words)) {
                            now.copy(text = now.text.drop(tapped.words.text.length))
                        } else {
                            now
                        }
                    onReady(ready, left)
                }
                val snapshots =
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
                        }
                // A provider URI is temporary. Only hand off files once their phone copies are complete.
                val ready =
                    combine(
                        snapshots,
                        intake.coming,
                        link.online ?: MutableStateFlow(true),
                        needsWake,
                    ) { current, copying, online, wake ->
                        current to ((!online || wake) && current?.tiles?.none { it.id in copying } == true)
                    }.first { (current, transfer) -> transfer || current?.sendState != SendState.Waiting }.first
                if (ready?.sendState == SendState.Waiting && ready.tiles.none { it.state.isFaulty }) {
                    watching.cancel()
                    if (waiting.take(message, owner)) submit(ready)
                    return@launch
                }
                if (ready?.sendState != SendState.Ready) return@launch owner.cancel()
                // Keep tracking replacements of the typed prefix and removal of a tile during the read.
                val editing =
                    launch(start = CoroutineStart.UNDISPATCHED) {
                        snapshots.first { it?.sendState != SendState.Ready }
                        owner.cancel()
                    }
                if (!session.checkAfterUpload()) return@launch owner.cancel()
                editing.cancel()
                watching.cancel()
                if (waiting.take(message, owner)) submit(ready)
            }
        waiting.start(message, job)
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
        waiting.cancel(message)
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
            waiting.changes
                .map { messages ->
                    messages.any { it.chat.workspace == address }
                }.distinctUntilChanged()
                .collectLatest { if (it) link.stayOpen() }
        }
    }
}

private fun Words.startsWith(start: Words): Boolean =
    text.startsWith(start.text) && start.text.all { it !in Words.Marks || pills[it] == start.pills[it] }
