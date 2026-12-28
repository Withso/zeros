package build.zeros.session

import build.zeros.composer.Composers
import build.zeros.core.Placement
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.UnsentDraft
import build.zeros.core.home.AccountPlace
import build.zeros.core.home.OrganizationHome
import build.zeros.core.pulls.AgentJob
import build.zeros.core.send.asDraft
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
        return OpenSession(home, chat, composers, work, lasting = scope).also { sessions[chat] = it }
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
        home.attachDrafts(composers.drafts)
        follow(home)
    }

    /** The phone keeps nothing for messages that arrived and for workspaces that this account lost. */
    private fun follow(home: OrganizationHome) {
        work.launch(start = CoroutineStart.UNDISPATCHED) {
            home.settled.collect { composers.letGo(it.asDraft) }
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
