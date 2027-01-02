package build.zeros.cloud

import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.HttpTransport
import build.zeros.core.ReplyTooLong
import build.zeros.core.SocketClosed
import build.zeros.core.StreamRefused
import build.zeros.core.StreamTransport
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.BufferedSink
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** Sends requests with OkHttp, which keeps no cookies and no cache unless it is given a place for them. */
public open class OkHttpTransport :
    HttpTransport,
    StreamTransport {
    internal val client: OkHttpClient =
        OkHttpClient
            .Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .readTimeout(TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .writeTimeout(TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build()

    /** The server sends something every minute. */
    private val streams = client.newBuilder().readTimeout(STREAM_SILENCE_SECONDS, TimeUnit.SECONDS).build()

    /** A ping that isn't answered in time ends the socket. */
    private val sockets = client.newBuilder().pingInterval(PING_SECONDS, TimeUnit.SECONDS).build()

    override suspend fun send(request: HttpRequest): HttpResponse {
        val patient = request.patience?.let { client.newBuilder().readTimeout(it).build() } ?: client
        return patient.newCall(request.outgoing().build()).reply()
    }

    override fun lines(request: HttpRequest): Flow<String> =
        callbackFlow {
            val call = streams.newCall(request.outgoing().build())
            // Executed here, because OkHttp's own threads take only five calls for one server at a time.
            launch(Dispatchers.IO) {
                val broken =
                    try {
                        call.execute().use { response ->
                            if (response.isEventStream) {
                                val source = response.body.source()
                                while (!source.exhausted()) send(source.readUtf8LineStrict(LONGEST_LINE))
                                null
                            } else {
                                StreamRefused(response.complete())
                            }
                        }
                    } catch (error: IOException) {
                        error
                    }
                // Thrown, or given to one who is just leaving, the end of a call that nobody waits for any more would
                // still reach that one.
                if (isActive) close(broken)
            }
            awaitClose { call.cancel() }
        }

    override fun messages(
        request: HttpRequest,
        subprotocol: String,
        outgoing: ReceiveChannel<String>,
    ): Flow<String> =
        callbackFlow {
            val listener =
                object : WebSocketListener() {
                    override fun onOpen(
                        webSocket: WebSocket,
                        response: Response,
                    ) {
                        request.onProtocol?.invoke(response.header("Sec-WebSocket-Protocol"))
                    }

                    override fun onMessage(
                        webSocket: WebSocket,
                        text: String,
                    ) {
                        trySend(text)
                    }

                    override fun onClosing(
                        webSocket: WebSocket,
                        code: Int,
                        reason: String,
                    ) {
                        end(SocketClosed(code, reason))
                    }

                    override fun onFailure(
                        webSocket: WebSocket,
                        t: Throwable,
                        response: Response?,
                    ) {
                        val refused = response?.takeIf { it.code != SWITCHING }
                        end(if (refused == null) IOException(t) else refusal(refused))
                    }

                    /** Not for one who has just left. The server answers that with an end of its own. */
                    private fun end(why: Exception) {
                        if (isActive) close(why)
                    }
                }
            val opening = request.outgoing().header("Sec-WebSocket-Protocol", subprotocol).build()
            val socket = sockets.newWebSocket(opening, listener)
            val sending = launch { for (text in outgoing) socket.send(text) }
            awaitClose {
                sending.cancel()
                socket.close(NORMAL_CLOSURE, null)
            }
        }.buffer(Channel.UNLIMITED)

    private companion object {
        const val TIMEOUT_SECONDS = 20L
        const val STREAM_SILENCE_SECONDS = 150L
        const val PING_SECONDS = 30L
        const val LONGEST_LINE = 64L * 1024
        const val SWITCHING = 101
        const val NORMAL_CLOSURE = 1000
    }
}

private fun HttpRequest.outgoing(): Request.Builder =
    Request
        .Builder()
        .url(url)
        .method(method, body?.let(::OnceBody))
        .apply { headers.forEach { (name, value) -> header(name, value) } }

private fun refusal(response: Response): Exception =
    try {
        StreamRefused(response.use { it.complete() })
    } catch (broken: IOException) {
        broken
    }

private val Response.isEventStream: Boolean
    get() = code == 200 && body.contentType()?.subtype == "event-stream"

private fun Response.complete(): HttpResponse =
    HttpResponse(
        status = code,
        headers = headers.toMultimap().mapValues { (_, all) -> all.joinToString(", ") },
        body = body.source().use { if (it.request(LONGEST_REPLY + 1)) throw ReplyTooLong() else it.readByteArray() },
    )

/** In bytes. The app holds it once more as text and once in parts. */
private const val LONGEST_REPLY = 32L * 1024 * 1024

/**
 * OkHttp repeats a request by itself when a connection breaks. One with a body may have reached the server already, and
 * a sign-in is renewed only once with each credential, so the caller decides about sending it again.
 */
private class OnceBody(
    private val bytes: ByteArray,
) : RequestBody() {
    /** The caller's header says what it is. */
    override fun contentType(): MediaType? = null

    override fun contentLength(): Long = bytes.size.toLong()

    override fun isOneShot(): Boolean = true

    override fun writeTo(sink: BufferedSink) {
        sink.write(bytes)
    }
}

private suspend fun Call.reply(): HttpResponse = await { it.complete() }

/** Runs [read] on the reply before it returns, so a caller that goes away also stops a reply that is still arriving. */
internal suspend fun <T> Call.await(read: (Response) -> T): T =
    suspendCancellableCoroutine { waiting ->
        waiting.invokeOnCancellation { cancel() }
        enqueue(
            object : Callback {
                override fun onFailure(
                    call: Call,
                    e: IOException,
                ) {
                    waiting.resumeWithException(e)
                }

                override fun onResponse(
                    call: Call,
                    response: Response,
                ) {
                    val reply =
                        try {
                            response.use(read)
                        } catch (broken: IOException) {
                            waiting.resumeWithException(broken)
                            return
                        }
                    waiting.resume(reply)
                }
            },
        )
    }
