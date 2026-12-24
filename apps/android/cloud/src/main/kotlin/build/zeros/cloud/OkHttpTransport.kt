package build.zeros.cloud

import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.HttpTransport
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okio.BufferedSink
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** Sends requests with OkHttp, which keeps no cookies and no cache unless it is given a place for them. */
public class OkHttpTransport : HttpTransport {
    internal val client: OkHttpClient =
        OkHttpClient
            .Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .readTimeout(TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .writeTimeout(TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build()

    override suspend fun send(request: HttpRequest): HttpResponse {
        val outgoing =
            Request
                .Builder()
                .url(request.url)
                .method(request.method, request.body?.let(::OnceBody))
                .apply { request.headers.forEach { (name, value) -> header(name, value) } }
                .build()
        return client.newCall(outgoing).reply()
    }

    private companion object {
        const val TIMEOUT_SECONDS = 20L
    }
}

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

/** Reads the whole reply before it returns, so a caller that goes away also stops a reply that is still arriving. */
private suspend fun Call.reply(): HttpResponse =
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
                            response.use {
                                HttpResponse(
                                    status = it.code,
                                    headers = it.headers.toMultimap().mapValues { (_, all) -> all.joinToString(", ") },
                                    body = it.body.bytes(),
                                )
                            }
                        } catch (broken: IOException) {
                            waiting.resumeWithException(broken)
                            return
                        }
                    waiting.resume(reply)
                }
            },
        )
    }
