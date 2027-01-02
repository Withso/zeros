package build.zeros.session.chat

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import build.zeros.core.WorkspaceRepository
import build.zeros.core.asks.PlanResult
import build.zeros.core.asks.ViewerAsk
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.chat.Chat
import build.zeros.core.chat.ChatState
import build.zeros.core.chat.Transcript
import build.zeros.core.link.WorkspaceLink
import build.zeros.core.send.SentNames
import build.zeros.core.trouble.Stopped
import build.zeros.core.turns.AgentNow
import build.zeros.core.turns.Asked
import build.zeros.core.turns.Author
import build.zeros.core.turns.ChatPage
import build.zeros.core.turns.ChatReader
import build.zeros.core.turns.LiveAgent
import build.zeros.core.turns.LiveState
import build.zeros.core.turns.Merge
import build.zeros.core.turns.Turning
import build.zeros.core.turns.Working
import build.zeros.core.turns.WorkspaceFiles
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient

/** What the screen around a chat knows of it. */
@Immutable
public data class ChatFacts(
    /** As the server writes it. Null while nobody chose one. */
    val agentId: String? = null,
    val repositories: List<WorkspaceRepository> = emptyList(),
    /** The server doesn't know it before its first message. */
    val isNew: Boolean = false,
    /** The phone has no network. */
    val isOffline: Boolean = false,
    /** Null if nobody knows. What the workspace itself says counts more. */
    val isWorking: Boolean? = null,
    /** A question, a permission or a plan is open. */
    val isAskingPerson: Boolean = false,
    /** The setting "In-between messages". */
    val showsInBetween: Boolean = true,
    /** Who wrote a message, by its id. A present key with no author is the viewer. */
    val authors: Map<String, Author?> = emptyMap(),
    val unknownWriter: Author? = null,
    /** Messages of this phone that the chat doesn't have yet. */
    val outgoing: List<Asked> = emptyList(),
    val sentNames: Map<String, SentNames> = emptyMap(),
    /** The message that the first of them is said instead of. That one and all after it are gone. */
    val replaced: String? = null,
    /** The pull requests of the workspace that were merged. */
    val merges: List<Merge> = emptyList(),
    /** Who stopped a turn, by the message that began it. Null if nobody asked for that. */
    val stopped: Map<String, Stopped>? = null,
    /** The person tapped Stop, and the agent hasn't stopped yet. */
    val isStopping: Boolean = false,
    /** The agent tries to reach its model again since then, in the time of the server. */
    val reconnectingSince: Long? = null,
    /** The messages that a card above the field shows instead. */
    val inCards: Set<String> = emptySet(),
    val viewerPlan: ViewerAsk.Review? = null,
    val pendingPlan: WaitingAsk? = null,
    val planResults: Map<String, PlanResult> = emptyMap(),
    /** The id of the message that is in the field again. */
    val changing: String? = null,
    val canBranch: Boolean = false,
    val canChange: Boolean = false,
    val recoveryTurn: String? = null,
)

/**
 * A [chat] of a workspace with the newest of it, for as long as the app is in front. Something else has to keep the
 * chat current and the [link] open.
 */
@Composable
public fun rememberLiveChat(
    chat: Chat,
    /** Null for a person who may only read. */
    link: WorkspaceLink?,
    sentIds: StateFlow<Set<String>?>,
    facts: ChatFacts,
    requests: ChatRequests,
    clock: () -> Long = System::currentTimeMillis,
): OpenedChat {
    val scope = rememberCoroutineScope()
    val id = chat.address.chatId
    val agent =
        remember(link, id, facts.agentId, scope) {
            if (link == null || facts.agentId == null) null else LiveAgent(link, id, facts.agentId, scope)
        }
    // Only these say where a file lies. A push or a new pull request must not begin the chat anew.
    val folders = facts.repositories.map { it.repository to it.checkoutPath }
    val files = remember(link, folders) { link?.let { WorkspaceFiles(it, facts.repositories) } }
    val sources = remember(chat, agent, files) { WorkspaceSources(chat, agent, files, Web) }
    val opened = rememberOpenedChat(id, sources, requests, clock)
    val current by rememberUpdatedState(facts)
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val pages = remember(chat) { Pages() }
    SideEffect {
        opened.beginning = {
            current.outgoing.takeIf { it.isNotEmpty() }?.let { ChatContentState.Messages(pages.first(it)) }
        }
    }
    LaunchedEffect(opened, pages, chat, agent, link, sentIds, lifecycle, facts.isNew) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            val shown = if (current.isNew) chat.state else chat.showing(link, pages.hasSeenLiveRows)
            val activity = agent?.now ?: flowOf(AgentNow())
            combine(shown, activity, snapshotFlow { current }, sentIds) { state, now, known, _ ->
                Triple(state, now, known)
            }.conflate()
                .collect { (state, now, known) ->
                    // A worker echo can overtake the notification from the queue that sent it.
                    val ids = sentIds.value
                    if (ids == null && known.unknownWriter != null) return@collect
                    if (link != null && !known.isNew) pages.hasSeenLiveRows = true
                    opened.show(pages.contentOf(state, now, known, ids.orEmpty()))
                }
        }
    }
    return opened
}

/** A selection belongs to the laid out words of one row. Its offsets can become invalid when Markdown closes. */
private fun OpenedChat.show(next: ChatContentState) {
    val asked = held.menu?.item as? Asked
    if (asked != null && (next as? ChatContentState.Messages)?.chat?.page?.asked(asked.id) != asked) held.close()
    val key = held.selecting
    if (key != null) {
        fun ChatContentState.selected() =
            (this as? ChatContentState.Messages)?.chat?.let { it.lines.getOrNull(it.place(key)) }
        if (state.selected() != next.selected()) held.stopSelecting()
    }
    state = next
}

/** Makes the pages of one chat, each from the one before. Another agent may come while one is being made. */
private class Pages {
    // Losing write access during this visit must not discard a visible answer.
    var hasSeenLiveRows = false
    private val reader = ChatReader()
    private var last: Page? = null
    private val turn = Mutex()

    /** The first message is in the field or in the queue until the server has it, so there is nothing to wait for. */
    private var hasBegunHere = false

    suspend fun contentOf(
        state: ChatState,
        now: AgentNow,
        facts: ChatFacts,
        sentIds: Set<String>,
    ): ChatContentState = turn.withLock { make(state, now, facts, sentIds) }

    private suspend fun make(
        state: ChatState,
        now: AgentNow,
        facts: ChatFacts,
        sentIds: Set<String>,
    ): ChatContentState {
        if (facts.isNew) hasBegunHere = true
        val transcript = state.transcript.takeUnless { facts.isNew }
        if (transcript == null || transcript.messageCount == 0) {
            return when {
                facts.outgoing.isNotEmpty() -> ChatContentState.Messages(first(facts.outgoing))
                transcript == null && !facts.isNew -> nothing(state, facts)
                else -> ChatContentState.Empty
            }
        }
        val live =
            LiveState(
                isWorking = now.isWorking ?: facts.isWorking,
                isAskingPerson = facts.isAskingPerson,
                showsInBetween = facts.showsInBetween,
                authors = facts.authors,
                unknownWriter = facts.unknownWriter,
                sentIds = sentIds,
                sentNames = facts.sentNames,
                background = now.background,
                merges = facts.merges,
                stopped = facts.stopped,
                isStopping = facts.isStopping,
                reconnectingSince = facts.reconnectingSince,
                inCards = facts.inCards,
                viewerPlan = facts.viewerPlan,
                pendingPlan = facts.pendingPlan,
                planResults = facts.planResults,
                recoveryTurn = facts.recoveryTurn,
                isGone = now.isGone,
            )
        val page =
            last?.takeIf { it.transcript === transcript && it.live == live && it.isOf(facts) }
                ?: withContext(Dispatchers.Default) {
                    val read = reader.read(transcript, live).before(facts.replaced).with(facts.outgoing)
                    Page(transcript, live, facts.outgoing, facts.replaced, ShownChat(read.inPlace(), last?.shown))
                }.also { last = it }
        return ChatContentState.Messages(
            chat = page.shown,
            hasOlder = !transcript.isComplete,
            oldest = transcript.messages.firstOrNull()?.id,
            isLoadingOlder = state.isLoadingOlder,
            isGettingNews = state.readAt == null && state.failure == null,
            changing = facts.changing,
            canBranch = facts.canBranch,
            canChange = facts.canChange,
        )
    }

    /** The first messages of a chat, before the server has any. */
    fun first(outgoing: List<Asked>): ShownChat {
        val page = ChatPage(outgoing, startedAt = null)
        return started?.takeIf { it.page == page } ?: ShownChat(page).also { started = it }
    }

    private var started: ShownChat? = null

    /** When the chat began stands above its first message. A person who just sent that would see it pushed down. */
    private fun ChatPage.inPlace(): ChatPage = if (started == null) this else copy(startedAt = null)

    private fun nothing(
        state: ChatState,
        facts: ChatFacts,
    ): ChatContentState {
        val failure = state.failure
        if (failure == null) return if (hasBegunHere) ChatContentState.Empty else ChatContentState.Loading
        val why =
            when {
                failure.status == GONE -> ChatContentState.Nothing.Why.Gone
                facts.isOffline -> ChatContentState.Nothing.Why.Offline
                else -> ChatContentState.Nothing.Why.NotLoaded
            }
        return ChatContentState.Nothing(why, isTrying = state.isLoading)
    }

    private class Page(
        val transcript: Transcript,
        val live: LiveState,
        val outgoing: List<Asked>,
        val replaced: String?,
        val shown: ShownChat,
    ) {
        fun isOf(facts: ChatFacts): Boolean = outgoing == facts.outgoing && replaced == facts.replaced
    }

    private companion object {
        const val GONE = 404
    }
}

/** Without the message [id] and all after it. */
private fun ChatPage.before(id: String?): ChatPage {
    if (id == null) return this
    val place =
        items.indexOfFirst {
            it.id == id || (it is Asked && it.original?.id == id) ||
                (it is Turning && it.promptId == id)
        }
    return if (place < 0) this else copy(items = items.take(place))
}

/** What the agent does at this moment stays the last line. */

private fun ChatPage.with(outgoing: List<Asked>): ChatPage {
    val new = outgoing.filter { asked(it.id) == null }
    if (new.isEmpty()) return this
    val now = items.takeLastWhile { it is Working }
    return copy(items = items.dropLast(now.size) + new + now)
}

/** One for all chats, because each has its own threads and connections. */
private val Web by lazy { WebPictures(OkHttpClient()) }
