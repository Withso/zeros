package build.zeros.cloud

import build.zeros.core.home.AccountPictures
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

    override suspend fun read(account: String): ByteArray? {
        var url =
            gitHub
                .newBuilder()
                .addPathSegment("$account.png")
                .addQueryParameter("size", "120")
                .build()
        repeat(REQUESTS) {
            when (val answer = client.newCall(Request.Builder().url(url).build()).await(::answer)) {
                is Answer.Picture -> return answer.file
                is Answer.Elsewhere -> url = answer.url
            }
        }
        throw IOException("GitHub never named the picture")
    }

    private sealed interface Answer {
        class Picture(
            val file: ByteArray?,
        ) : Answer

        class Elsewhere(
            val url: HttpUrl,
        ) : Answer
    }

    /** GitHub answers with where the picture is: on its own servers, or it isn't asked for. */
    private fun answer(response: Response): Answer {
        val next = response.header("Location")?.takeIf { response.isRedirect }?.let(response.request.url::resolve)
        return when {
            next != null && allows(next) -> Answer.Elsewhere(next)
            response.code == OK -> Answer.Picture(response.picture())
            response.code == NOT_FOUND -> Answer.Picture(file = null)
            else -> throw IOException("GitHub answered with ${response.code}")
        }
    }

    private fun Response.picture(): ByteArray? {
        val source = body.source()
        return if (source.request(LARGEST + 1)) null else source.readByteArray()
    }

    internal companion object {
        private const val TIMEOUT_SECONDS = 20L
        private const val REQUESTS = 4
        private const val LARGEST = 1_000_000L
        private const val OK = 200
        private const val NOT_FOUND = 404

        fun isGitHub(url: HttpUrl): Boolean =
            url.isHttps && url.port == HttpUrl.defaultPort("https") &&
                (url.host == "github.com" || url.host.endsWith(".githubusercontent.com"))
    }
}
