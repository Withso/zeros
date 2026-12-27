package build.zeros.session.chat

import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Authenticator
import okhttp3.Call
import okhttp3.Callback
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume

/** Gets pictures from the web that an agent names. The question says nothing of the person, and is never sent openly. */
internal class WebPictures(
    client: OkHttpClient,
) {
    private val client =
        client
            .newBuilder()
            .apply {
                // They may add a key that is meant for one server only.
                interceptors().clear()
                networkInterceptors().clear()
            }.cookieJar(CookieJar.NO_COOKIES)
            .authenticator(Authenticator.NONE)
            .cache(null)
            .followRedirects(false)
            // Not even when a server sends it there.
            .followSslRedirects(false)
            .callTimeout(TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build()

    private val redirects =
        this.client
            .newBuilder()
            .followRedirects(true)
            .build()

    /** Null for everything that is no file of a sensible size. */
    suspend fun load(
        url: HttpUrl,
        followRedirects: Boolean = false,
    ): ByteArray? {
        if (!url.isHttps) return null
        val source = if (followRedirects) redirects else client
        val call = source.newCall(Request.Builder().url(url).build())
        return suspendCancellableCoroutine { waiting ->
            waiting.invokeOnCancellation { call.cancel() }
            call.enqueue(
                object : Callback {
                    override fun onFailure(
                        call: Call,
                        e: IOException,
                    ) = waiting.resume(null)

                    override fun onResponse(
                        call: Call,
                        response: Response,
                    ) = waiting.resume(response.file())
                },
            )
        }
    }

    private fun Response.file(): ByteArray? =
        use {
            try {
                val source = body.source()
                if (code != OK || source.request(LARGEST + 1)) null else source.readByteArray()
            } catch (_: IOException) {
                null
            }
        }

    private companion object {
        const val TIMEOUT_SECONDS = 30L
        const val OK = 200

        /** In bytes. */
        const val LARGEST = 10_000_000L
    }
}
