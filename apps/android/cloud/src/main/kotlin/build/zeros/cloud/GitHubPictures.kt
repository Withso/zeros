package build.zeros.cloud

import build.zeros.core.home.AccountPictures
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runInterruptible
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.util.concurrent.TimeUnit

/** Asks GitHub without a cookie or a key. The question names only the account. */
public class GitHubPictures internal constructor(
    private val gitHub: HttpUrl,
    private val allows: (HttpUrl) -> Boolean,
) : AccountPictures {
    public constructor() : this("https://github.com".toHttpUrl(), ::isGitHub)

    private val client =
        OkHttpClient
            .Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .callTimeout(TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build()

    override suspend fun read(account: String): ByteArray? =
        runInterruptible(Dispatchers.IO) {
            val first =
                gitHub
                    .newBuilder()
                    .addPathSegment("$account.png")
                    .addQueryParameter("size", "120")
                    .build()
            follow(first, REDIRECTS)
        }

    /** GitHub answers with where the picture is: on its own servers, or it isn't asked for. */
    private fun follow(
        url: HttpUrl,
        redirects: Int,
    ): ByteArray? {
        client.newCall(Request.Builder().url(url).build()).execute().use { response ->
            val next = response.header("Location")?.takeIf { response.isRedirect }?.let(url::resolve)
            return when {
                next != null && redirects > 0 && allows(next) -> follow(next, redirects - 1)
                response.code == OK -> response.picture()
                response.code == NOT_FOUND -> null
                else -> throw IOException("GitHub answered with ${response.code}")
            }
        }
    }

    private fun Response.picture(): ByteArray? {
        val source = body.source()
        return if (source.request(LARGEST + 1)) null else source.readByteArray()
    }

    internal companion object {
        private const val TIMEOUT_SECONDS = 20L
        private const val REDIRECTS = 3
        private const val LARGEST = 1_000_000L
        private const val OK = 200
        private const val NOT_FOUND = 404

        fun isGitHub(url: HttpUrl): Boolean =
            url.isHttps && url.port == HttpUrl.defaultPort("https") &&
                (url.host == "github.com" || url.host.endsWith(".githubusercontent.com"))
    }
}
