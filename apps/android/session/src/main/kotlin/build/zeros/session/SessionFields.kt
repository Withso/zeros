package build.zeros.session

import build.zeros.composer.Composers
import build.zeros.core.Placement
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.UnsentDraft
import build.zeros.core.home.AccountPlace
import build.zeros.core.home.OrganizationHome
import build.zeros.core.pulls.AgentJob
import build.zeros.core.send.QueuedMessage
import build.zeros.core.send.asDraft
import build.zeros.core.send.choice
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

/**
 * What a person writes in the sessions of one account, from the sign-in to its end. All of it belongs to the main
 * thread, which [scope] runs on.
 */
public class SessionFields(
    public val composers: Composers,
    /** Where the person is. A message arrives also while none of its sessions is open. */
    place: Flow<AccountPlace>,
    private val scope: CoroutineScope,
) {
    private var home: OrganizationHome? = null
    private var work = scope
    private val sessions = mutableMapOf<ChatAddress, OpenSession>()

    init {
        scope.launch { place.collect { if (it is AccountPlace.Inside) enter(it.home) } }
    }

    /** Always the same one for a session, because a message can wait for its files after the screen was left. */
    internal fun session(
        home: OrganizationHome,
        chat: ChatAddress,
    ): OpenSession {
        enter(home)
        sessions[chat]?.takeIf { it.isCurrent }?.let { return it }
        return OpenSession(home, chat, this, work, lasting = scope).also { sessions[chat] = it }
    }

    /** Has the agent of a session do a [job]. False when it couldn't be taken. It is asked for from any thread. */
    public suspend fun give(
        home: OrganizationHome,
        chat: ChatAddress,
        job: AgentJob,
    ): Boolean = withContext(scope.coroutineContext.minusKey(Job)) { session(home, chat).give(job) }

    /** What the person has written in a workspace and not sent, by the session. */
    internal fun drafts(workspaceId: String): Flow<Map<String, UnsentDraft>> =
        composers.drafts.unsent
            .map { all ->
                all
                    .filterKeys {
                        it.workspace.workspaceId.equals(
                            workspaceId,
                            ignoreCase = true,
                        )
                    }.mapKeys { it.key.chatId }
            }.distinctUntilChanged()

    private fun enter(home: OrganizationHome) {
        if (home === this.home) return
        // Another organization was open until now, so what its sessions follow has ended.
        sessions.values.forEach { it.end() }
        if (work !== scope) work.cancel()
        work = CoroutineScope(scope.coroutineContext + SupervisorJob(scope.coroutineContext.job))
        sessions.clear()
        this.home = home
        follow(home, work)
    }

    /** Keep uploads and unsent-file ownership alive without changing the session on screen. */
    public suspend fun deliver(
        home: OrganizationHome,
        run: suspend () -> Unit,
    ) {
        withContext(scope.coroutineContext.minusKey(Job)) {
            if (home === this@SessionFields.home) return@withContext run()
            val delivery = CoroutineScope(coroutineContext + SupervisorJob(coroutineContext.job))
            try {
                follow(home, delivery)
                run()
            } finally {
                delivery.cancel()
            }
        }
    }

    /** A refused row and its replacement field must change owners in the same store transaction. */
    private suspend fun recover(
        home: OrganizationHome,
        chat: ChatAddress,
        message: QueuedMessage,
    ) {
        val drafts = composers.drafts
        val workspace = chat.workspace.workspaceId
        if (message.returnsEdit) {
            drafts.awaitSubmission(chat)
            home.senders.open(workspace, chat.chatId).returnEdit(message, drafts)
            return
        }
        val rooms = home.rooms.open(workspace)
        rooms.refusedAsDeleted(chat.chatId)
        drafts.awaitSubmission(chat)
        if (home.senders.recoveries.value[chat] != message) return
        val sender = home.senders.open(workspace, chat.chatId)
        val next = chat.copy(chatId = UUID.randomUUID().toString())
        val edit = drafts[chat].revision?.takeIf { !it.isInSession && it.id == message.id }
        val original = message.content.asDraft
        val recovered =
            (edit?.message ?: original).copy(
                choice = edit?.choice ?: message.options.choice,
                handoff = original.handoff,
            )
        val moved =
            drafts
                .move(chat, next, isEdit = true, read = { recovered }) { move ->
                    sender.recover(message, move)
                }.await()
        if (moved) rooms.recovered(chat.chatId, next.chatId)
    }

    /** The phone keeps nothing for messages that arrived and for workspaces that this account lost. */
    private fun follow(
        home: OrganizationHome,
        work: CoroutineScope,
    ) {
        home.attachDrafts(composers.drafts) { chat, draft ->
            composers.upload(chat.workspace, home.composerLink(chat.workspace.workspaceId), draft)
        }
        work.launch(start = CoroutineStart.UNDISPATCHED) {
            home.settled.collect { composers.letGo(it.asDraft) }
        }
        work.launch {
            composers.drafts.restored()
            home.senders.recoveries.collect { pending ->
                for ((chat, message) in pending) recover(home, chat, message)
            }
        }
        work.launch {
            val forgotten = mutableSetOf<String>()
            home.ended.collect { ended ->
                (ended - forgotten).forEach { composers.drafts.forget(Placement.Cloud, it) }
                forgotten += ended
            }
        }
    }
}
