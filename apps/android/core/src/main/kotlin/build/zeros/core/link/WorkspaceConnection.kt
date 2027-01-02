package build.zeros.core.link

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.CloudFailure.Reason
import build.zeros.core.HttpRequest
import build.zeros.core.SocketClosed
import build.zeros.core.StreamRefused
import build.zeros.core.StreamTransport
import build.zeros.core.auth.exception
import build.zeros.core.home.Connection
import build.zeros.core.isServerUpdate
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.SendChannel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.io.IOException
import java.time.Clock
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.random.Random
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/**
 * Connected while someone needs it, and a little longer, so the next session of the same workspace finds it open.
 * Everything here runs on the one thread of [scope].
 */
public class WorkspaceConnection internal constructor(
    private val workspaceId: String,
    private val client: CloudClient,
    private val streams: StreamTransport,
    private val scope: CoroutineScope,
    private val clock: Clock,
) : WorkspaceLink {
    private val mutableState = MutableStateFlow(LinkState.Closed)
    override val state: StateFlow<LinkState> = mutableState.asStateFlow()

    private val interrupted = MutableStateFlow(Connection.Live)
    public val interruption: StateFlow<Connection> = interrupted.asStateFlow()

    private val needed = MutableStateFlow(0)

    /** How often a screen started to need it. */
    private val visits = MutableStateFlow(0)
    private val retries = MutableStateFlow(0)

    /** One for each screen, so the same session can be there more than once. */
    private val chats = mutableListOf<LinkedChat>()
    private val collectors = mutableListOf<SendChannel<LinkFrame>>()
    private val memory = LinkMemory()

    /** Only while the link is open. */
    private var socket: LinkSocket? = null

    /** Why it is asleep or refused. */
    private var refusal: CloudFailure? = null
    private var hasEnded = false
    private val connecting: Job

    init {
        connecting =
            scope.launch {
                while (true) {
                    needed.first { it > 0 }
                    coroutineScope {
                        val open = launch { keepOpen() }
                        do {
                            needed.first { it == 0 }
                        } while (withTimeoutOrNull(GRACE) { needed.first { it > 0 } } != null)
                        open.cancelAndJoin()
                    }
                }
            }
    }

    override val frames: Flow<LinkFrame> =
        flow {
            val news = Channel<LinkFrame>(Channel.UNLIMITED)
            try {
                here {
                    memory.frames.forEach(news::trySend)
                    collectors += news
                }
                for (frame in news) emit(frame)
            } finally {
                news.cancel()
            }
        }

    /** Keeps the link open until it is cancelled. The app calls it while a screen that needs the link is shown. */
    public suspend fun stayOpen() {
        visits.update { it + 1 }
        needing { awaitCancellation() }
    }

    /**
     * The same for one session. The workspace tells of its new questions and approvals in any case, but of those that
     * are open already only when it is asked for the session, which happens here each time the link opens.
     */
    public suspend fun stayOpen(
        chatId: String,
        agentId: String,
    ) {
        val chat = LinkedChat(chatId, agentId)
        here {
            val isFirst = chat !in chats
            chats += chat
            try {
                if (isFirst) {
                    // Its last answer may be old by now, and the next one is on its way.
                    memory.forget(chatId)
                    socket?.load(chat)
                }
                stayOpen()
            } finally {
                chats -= chat
            }
        }
    }

    /** There is reason to think that the workspace runs now, so the next try doesn't wait. */
    public fun retry() {
        retries.update { it + 1 }
    }

    /** Wait before a final history check. Never wait for a new connection after that check. */
    internal suspend fun <T> withSocket(work: suspend (LinkSocket) -> T): T = needing { here { work(opened()) } }

    override suspend fun ask(
        type: String,
        fields: JsonObject,
        timeout: Duration,
    ): JsonElement = needing { here { opened().ask(type, fields, timeout) } }

    override suspend fun reply(
        type: String,
        fields: JsonObject,
        currentConnection: LinkFrame?,
        sent: (String) -> Unit,
    ): JsonElement =
        needing {
            here {
                // Even a reconnect to the same worker needs fresh proof of the turn owner.
                val link =
                    when {
                        currentConnection == null -> opened()
                        currentConnection === memory.ready -> socket ?: throw CloudFailure(Reason.Unreachable)
                        else -> throw CloudFailure(Reason.Unreachable)
                    }
                link.ask(type, fields, PATIENCE, sent)
            }
        }

    override suspend fun send(
        type: String,
        fields: JsonObject,
    ): Unit = needing { here { opened().send(type, fields) } }

    /** The access to the workspace ended. Nothing opens this link again. */
    internal fun end() {
        hasEnded = true
        refusal = CloudFailure(Reason.Refused, NOT_FOUND, "not_found")
        connecting.cancel()
        mutableState.value = LinkState.Refused
    }

    private suspend fun <T> needing(work: suspend () -> T): T {
        needed.update { it + 1 }
        try {
            return work()
        } finally {
            needed.update { it - 1 }
        }
    }

    private suspend fun <T> here(work: suspend () -> T): T =
        withContext(scope.coroutineContext.minusKey(Job)) { work() }

    /** Waits for the connection only while it may still come. */
    private suspend fun opened(): LinkSocket =
        withTimeoutOrNull(PATIENCE) {
            state
                .mapNotNull { state ->
                    if (state == LinkState.Asleep || state == LinkState.Refused) throw checkNotNull(refusal)
                    if (!connecting.isActive) throw CloudFailure(Reason.Unreachable)
                    socket
                }.first()
        } ?: throw CloudFailure(Reason.Unreachable)

    /** Connects again each time the connection ends, less and less often while it doesn't open. */
    private suspend fun keepOpen(): Nothing {
        var wait = FIRST_WAIT
        mutableState.value = LinkState.Opening
        try {
            while (true) {
                var retry = retries.value
                var wasOpen = false
                val end =
                    connection {
                        wasOpen = true
                        interrupted.value = Connection.Live
                    }
                if (wasOpen) {
                    wait = FIRST_WAIT
                    retry = retries.value
                }
                if (end.code == LinkProtocol.NOT_RUNNING || end.code == LinkProtocol.UNAVAILABLE) {
                    interrupted.value = Connection.Live
                    refusal = end
                    mutableState.value = LinkState.Asleep
                } else if (end.isLasting) {
                    interrupted.value = Connection.Live
                    refusal = end
                    mutableState.value = LinkState.Refused
                    val visit = visits.value
                    visits.first { it != visit }
                    mutableState.value = LinkState.Opening
                    wait = FIRST_WAIT
                    continue
                } else if (isServerUpdate(end.code)) {
                    interrupted.value = Connection.Updating
                } else if (wasOpen) {
                    interrupted.value = Connection.Reconnecting
                }
                // Many phones lose a server at the same moment, and shouldn't all come back at the same one.
                val pause = wait * Random.nextDouble(0.75, 1.25)
                if (withTimeoutOrNull(pause) { retries.first { it != retry } } == null) {
                    wait = minOf(wait * 2, LONGEST_WAIT)
                } else {
                    wait = FIRST_WAIT
                    mutableState.value = LinkState.Opening
                }
            }
        } finally {
            interrupted.value = Connection.Live
            mutableState.value = if (hasEnded) LinkState.Refused else LinkState.Closed
        }
    }

    /** One connection, from its ticket to why it ended. Each one needs a new ticket. */
    private suspend fun connection(onOpen: () -> Unit): CloudFailure =
        try {
            val ticket = client.connect(workspaceId)
            val explicit = AtomicBoolean()
            val request = ticket.request { explicit.set(it == LinkProtocol.NO_WAKING) }
            mutableState.value = LinkState.Opening
            follow(request, ticket.subprotocols, onOpen, explicit::get)
        } catch (failure: CloudFailure) {
            failure
        } catch (refused: StreamRefused) {
            val status = refused.response.status
            // Only the ticket is to blame for the first of them, and the next one is new.
            val isPassing = status in PASSING || status !in 400..499
            val code = if (status == 503) refused.response.exception(clock.instant()).code else null
            CloudFailure(if (isPassing) Reason.Unreachable else Reason.Refused, status, code)
        } catch (closed: SocketClosed) {
            when {
                closed.code == MACHINE_STOPPED -> CloudFailure(Reason.Refused, code = LinkProtocol.NOT_RUNNING)
                closed.restarting -> CloudFailure(Reason.Unreachable, code = "maintenance")
                else -> CloudFailure(Reason.Unreachable)
            }
        } catch (_: IOException) {
            CloudFailure(Reason.Unreachable)
        } catch (_: IllegalArgumentException) {
            CloudFailure(Reason.Unreachable)
        }

    /** Asked again at once, the server would say the same. Any other conflict, such as rights that just changed, passes. */
    private val CloudFailure.isLasting: Boolean
        get() =
            when (reason) {
                Reason.SignIn -> true
                Reason.Refused -> status != CONFLICT || code == "client_update_required"
                else -> false
            }

    private suspend fun follow(
        request: HttpRequest,
        subprotocols: String,
        onOpen: () -> Unit,
        explicit: () -> Boolean,
    ): Nothing =
        coroutineScope {
            val outgoing = Channel<String>(Channel.UNLIMITED)
            val current = LinkSocket(outgoing, clock, explicit)
            val opening =
                launch {
                    delay(LONGEST_OPENING)
                    throw IOException("not ready")
                }
            try {
                streams.messages(request, subprotocols, outgoing).collect { text ->
                    val frame = current.read(text) ?: return@collect
                    if (frame.type == LinkProtocol.REJECTED) {
                        throw CloudFailure(Reason.Refused, code = frame.fields.text("reason"))
                    }
                    tell(frame)
                    if (frame.type == LinkProtocol.READY) {
                        opening.cancel()
                        current.start(frame)
                        chats.distinct().forEach(current::load)
                        socket = current
                        onOpen()
                        mutableState.value = LinkState.Open
                    }
                }
                throw IOException("ended")
            } finally {
                socket = null
                current.fail()
                memory.clear()
                mutableState.value = LinkState.Opening
            }
        }

    private fun tell(frame: LinkFrame) {
        memory.note(frame)
        collectors.removeAll { it.trySend(frame).isClosed }
    }

    private companion object {
        val GRACE: Duration = 5.seconds
        val PATIENCE: Duration = 10.seconds
        val FIRST_WAIT: Duration = 1.seconds
        val LONGEST_WAIT: Duration = 60.seconds

        /** The server itself looks for the workspace for a minute. */
        val LONGEST_OPENING: Duration = 75.seconds

        const val NOT_FOUND = 404
        const val CONFLICT = 409

        /** The server closes the socket with it when the workspace stops. */
        const val MACHINE_STOPPED = 4009
        val PASSING = setOf(401, 408, 429)
    }
}
