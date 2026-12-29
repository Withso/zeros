package build.zeros.core.live

import build.zeros.core.HttpRequest
import build.zeros.core.SocketClosed
import build.zeros.core.StreamRefused
import build.zeros.core.StreamTransport
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import build.zeros.core.auth.AuthFailure
import build.zeros.core.auth.AuthSession
import build.zeros.core.auth.HttpException
import build.zeros.core.auth.Issued
import build.zeros.core.auth.SignInState
import build.zeros.core.auth.exception
import build.zeros.core.isServerUpdate
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.SendChannel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import java.io.IOException
import java.time.Instant
import kotlin.random.Random
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

/** What the server said has changed. It never says how, so whoever shows it reads it again. */
public sealed interface LiveNotice {
    /** Something may have changed without a notice. */
    public data object Everything : LiveNotice

    public data class WorkspaceChanged(
        val organizationId: String,
        val workspaceId: String,
    ) : LiveNotice

    /** How far the history of some of its sessions is. */
    public data class ChatsChanged(
        val workspaceId: String,
        /** Null when there are more than the server names, so any can have changed. */
        val revisions: Map<String, Long>?,
    ) : LiveNotice

    /** It was deleted, or this account can't see it any more. */
    public data class WorkspaceRemoved(
        val workspaceId: String,
    ) : LiveNotice
}

/**
 * The two connections that keep one account up to date while the app is on screen: the events of the account, and the
 * socket they offer, which says what the agents are doing. Everything here runs on one thread, the one that calls it.
 */
public class LiveConnection(
    private val session: AuthSession,
    private val account: AccountKey,
    private val api: String,
    private val transport: StreamTransport,
) {
    private val mutableTurns = MutableStateFlow<Map<String, Map<String, LiveState>>>(emptyMap())

    /**
     * For each workspace, by lowercase ID, its sessions that aren't idle. One that is missing is not known now, which is
     * never the same as idle.
     */
    public val turns: StateFlow<Map<String, Map<String, LiveState>>> = mutableTurns.asStateFlow()

    private val mutableIsAway = MutableStateFlow(false)

    /**
     * While this runs and lost a connection it had. Most of the time it is back sooner than anyone needs to know. Before
     * the first one, a list that couldn't be read says more.
     */
    public val isAway: StateFlow<Boolean> = mutableIsAway.asStateFlow()

    private val eventsUpdating = MutableStateFlow(false)
    private val socketUpdating = MutableStateFlow(false)
    internal val updating = combine(eventsUpdating, socketUpdating) { events, socket -> events || socket }

    private var hadEvents = false
    private val hasEvents = MutableStateFlow(false)
    private val hasSocket = MutableStateFlow(false)

    private val followed = MutableStateFlow(emptySet<String>())
    private val retries = MutableStateFlow(0)

    /** The last event that was dealt with. The server keeps them for weeks and sends the later ones again. */
    private var cursor: Long? = null

    /** The workspaces whose agents [turns] tells about, the most important ones first. */
    public fun follow(workspaceIds: List<String>) {
        followed.value = workspaceIds.take(AccountStream.MAX_WORKSPACES).mapTo(mutableSetOf()) { it.lowercase() }
    }

    /** The phone has a connection again, so the next try doesn't wait. */
    public fun retry() {
        retries.value += 1
    }

    /**
     * Stays connected until it is cancelled or this account is no longer signed in. [notice] says what to read again. The
     * first one is [LiveNotice.Everything]: what was read before it can lack a change that no later one names.
     */
    public suspend fun run(notice: (LiveNotice) -> Unit) {
        val offer = MutableStateFlow<String?>(null)
        coroutineScope {
            val connections =
                launch {
                    launch {
                        combine(hasEvents, hasSocket, offer) { events, socket, url ->
                            hadEvents && (!events || (url != null && !socket))
                        }.collect { mutableIsAway.value = it }
                    }
                    launch {
                        offer.collectLatest { url ->
                            if (url != null) keepOpen(socketUpdating) { listen(url, it, notice) }
                            socketUpdating.value = false
                        }
                    }
                    keepOpen(eventsUpdating) { issued -> events(cursor ?: newest(notice), issued, offer, notice) }
                }
            try {
                session.state.first { (it as? SignInState.SignedIn)?.me?.user?.id != account.accountId }
            } finally {
                connections.cancel()
                mutableIsAway.value = false
                eventsUpdating.value = false
                socketUpdating.value = false
            }
        }
    }

    /** Opens a connection again each time it ends, less and less often while it doesn't last. */
    private suspend fun keepOpen(
        updating: MutableStateFlow<Boolean>,
        open: suspend (Issued) -> Unit,
    ): Nothing {
        var wait = FIRST_WAIT
        var refused: Issued? = null
        while (true) {
            var retry = retries.value
            var issued: Issued? = null
            try {
                session.verify()
                issued = session.issue(account, refused)
                refused = null
                coroutineScope {
                    val lasting =
                        launch {
                            delay(LASTING)
                            wait = FIRST_WAIT
                            retry = retries.value
                        }
                    open(issued)
                    lasting.cancel()
                }
            } catch (_: AuthFailure) {
            } catch (refusal: StreamRefused) {
                if (refusal.response.status == 503 && isServerUpdate(refusal.response.exception(Instant.now()).code)) {
                    updating.value = true
                }
                check { session.refused(refusal.response, checkNotNull(issued)) }
            } catch (closed: SocketClosed) {
                if (closed.restarting) updating.value = true
                when (closed.code) {
                    ACCESS_REVOKED -> check { session.confirm(checkNotNull(issued)) }
                    TOKEN_EXPIRED, REAUTHENTICATION_REFUSED -> refused = issued
                }
            } catch (failure: HttpException) {
                if (failure.status == 503 && isServerUpdate(failure.code)) updating.value = true
            } catch (_: IOException) {
            } catch (_: IllegalArgumentException) {
            }
            // Many phones lose a server at the same moment, and shouldn't all come back at the same one.
            withTimeoutOrNull(wait * Random.nextDouble(0.75, 1.25)) { retries.first { it != retry } }
            wait = minOf(wait * 2, LONGEST_WAIT)
        }
    }

    /** Ends the sign-in if it is over. Without an answer nothing is proven, and the next try asks again. */
    private suspend fun check(ask: suspend () -> Unit) {
        try {
            ask()
        } catch (_: AuthFailure) {
        }
    }

    /** Where the events are now. The ones before are part of everything that is read from here on. */
    private suspend fun newest(notice: (LiveNotice) -> Unit): Long {
        val reply = session.send(HttpRequest("GET", "$api/v1/auth/snapshot", JSON), account)
        val newest = WireJson.decodeFromString<Snapshot>(reply.body.decodeToString()).cursor
        cursor = newest
        notice(LiveNotice.Everything)
        return newest
    }

    private suspend fun events(
        after: Long,
        issued: Issued,
        offer: MutableStateFlow<String?>,
        notice: (LiveNotice) -> Unit,
    ) {
        val headers = mapOf("Accept" to "text/event-stream", "Last-Event-ID" to "$after")
        val request = session.authorized(HttpRequest("GET", "$api/v1/auth/events", headers), issued)
        try {
            transport.lines(request).serverEvents().collect { event ->
                when (event.name) {
                    "ready" -> {
                        offer.value = offeredSocket(event)
                        hadEvents = true
                        hasEvents.value = true
                        eventsUpdating.value = false
                    }

                    in REVOCATIONS -> {
                        session.confirm(issued)
                    }

                    in ACCESS_CHANGES -> {
                        refresh(notice)
                    }

                    else -> {
                        if (event.isAboutOrganization) session.refresh() else event.notice()?.let(notice)
                    }
                }
                // Only now, so that an event whose reading failed comes again.
                event.id?.let { cursor = it }
            }
        } finally {
            hasEvents.value = false
        }
    }

    /** The token goes to the server's own address and to no other. */
    private fun offeredSocket(ready: ServerEvent): String? {
        val own = api.replaceFirst("https://", "wss://") + AccountStream.PATH
        return own.takeIf { ready.offers(AccountStream.FEATURE) && ready.text("accountStreamUrl") == own }
    }

    /** What the account may do is part of every workspace as well. */
    private suspend fun refresh(notice: (LiveNotice) -> Unit) {
        session.refresh()
        notice(LiveNotice.Everything)
    }

    private fun ServerEvent.notice(): LiveNotice? {
        val (workspaceId, change) =
            when (name) {
                "organization.data_changed" -> workspaceChange ?: return null
                "workspace.authorization_changed" -> (text("workspaceId") ?: return null) to null
                else -> return null
            }
        if (change == "deleted") return LiveNotice.WorkspaceRemoved(workspaceId)
        return LiveNotice.WorkspaceChanged(text("organizationId") ?: return null, workspaceId)
    }

    private suspend fun listen(
        url: String,
        issued: Issued,
        notice: (LiveNotice) -> Unit,
    ) {
        val workspaces = FollowedWorkspaces()
        val outgoing = Channel<String>(Channel.UNLIMITED)
        val starts = MutableStateFlow(0)
        var features = emptyList<String>()
        var token = issued
        coroutineScope {
            val following =
                launch {
                    combine(followed, starts, ::Pair).conflate().collect { (ids, start) ->
                        if (start == 0) return@collect
                        val requests = workspaces.follow(ids)
                        requests.forEach { outgoing.send(it) }
                        mutableTurns.value = workspaces.turns()
                        delay(REQUEST_SPACING * requests.size)
                    }
                }
            try {
                val request = session.authorized(HttpRequest("GET", url), issued)
                transport.messages(request, AccountStream.PROTOCOL, outgoing).collect { text ->
                    when (val frame = StreamFrame.parse(text)) {
                        is StreamFrame.Ready -> {
                            features = frame.features.orEmpty()
                            workspaces.ready(frame)
                            hasSocket.value = true
                            socketUpdating.value = false
                            starts.value += 1
                        }

                        is StreamFrame.State -> {
                            workspaces.state(frame)
                            starts.value += 1
                        }

                        is StreamFrame.Subscribed -> {
                            workspaces.answer(frame).forEach(notice)
                        }

                        is StreamFrame.Messages -> {
                            notice(LiveNotice.ChatsChanged(frame.workspaceId, mapOf(frame.chatId to frame.revision)))
                        }

                        is StreamFrame.Live -> {
                            workspaces.live(frame)
                        }

                        is StreamFrame.Removed -> {
                            workspaces.remove(frame.workspaceId)
                            notice(LiveNotice.WorkspaceRemoved(frame.workspaceId))
                        }

                        StreamFrame.Expiring -> {
                            launch { renew(features, token, outgoing)?.let { token = it } }
                        }

                        StreamFrame.Unknown -> {}
                    }
                    mutableTurns.value = workspaces.turns()
                }
            } finally {
                following.cancel()
                hasSocket.value = false
                mutableTurns.value = emptyMap()
            }
        }
    }

    /** Gives the socket the token after [last]. Without it the server closes the socket, and the next one gets it. */
    private suspend fun renew(
        features: List<String>,
        last: Issued,
        outgoing: SendChannel<String>,
    ): Issued? {
        val type =
            when {
                AccountStream.REAUTHENTICATE in features -> "reauthenticate"
                AccountStream.RENEW in features -> "renew"
                else -> return null
            }
        val next =
            try {
                session.issue(account, last)
            } catch (_: AuthFailure) {
                return null
            }
        outgoing.send(WireJson.encodeToString(Renewal(type, "renewal", next.token.value)))
        return next
    }

    @Serializable
    private class Snapshot(
        val cursor: Long,
    )

    @Serializable
    private class Renewal(
        val type: String,
        val id: String,
        val token: String,
    )

    private companion object {
        val REVOCATIONS = setOf("session.revoked", "account.revoked")
        val ACCESS_CHANGES =
            setOf(
                "account.authorization_changed",
                "organization.access_revoked",
                "organization.authorization_changed",
            )
        val JSON = mapOf("Accept" to "application/json")
        val FIRST_WAIT: Duration = 2.seconds
        val LONGEST_WAIT: Duration = 60.seconds
        val LASTING: Duration = 60.seconds

        /** The server closes a socket that asks more than 30 times in a minute. */
        val REQUEST_SPACING: Duration = 2_500.milliseconds

        const val ACCESS_REVOKED = 4001
        const val TOKEN_EXPIRED = 4002
        const val REAUTHENTICATION_REFUSED = 4004
    }
}
