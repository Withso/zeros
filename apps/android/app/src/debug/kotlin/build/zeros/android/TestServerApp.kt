package build.zeros.android

import android.content.Context
import androidx.core.content.edit
import build.zeros.cloud.OkHttpTransport
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.flow.Flow

/** The app of debug builds, which can use a test server on the computer instead of Alpha. */
class TestServerApp : ZerosApp() {
    public override val transport: OkHttpTransport by lazy { TestServerTransport { testServer } }

    private val choices by lazy { getSharedPreferences("test-server", Context.MODE_PRIVATE) }

    /** Such as `http://127.0.0.1:8790`. Null means Alpha. It is kept, because Android may end the app at any time. */
    var testServer: String?
        get() = choices.getString(ADDRESS, null)
        set(address) = choices.edit(commit = true) { putString(ADDRESS, address) }

    private companion object {
        const val ADDRESS = "address"
    }
}

/** Sends everything to [server]. The `Host` header still names whom the app meant, and the server answers as that one. */
private class TestServerTransport(
    private val server: () -> String?,
) : OkHttpTransport() {
    override suspend fun send(request: HttpRequest): HttpResponse = super.send(request.redirected())

    override fun lines(request: HttpRequest): Flow<String> = super.lines(request.redirected())

    override fun messages(
        request: HttpRequest,
        subprotocol: String,
        outgoing: ReceiveChannel<String>,
    ): Flow<String> = super.messages(request.redirected(), subprotocol, outgoing)

    private fun HttpRequest.redirected(): HttpRequest {
        val server = server() ?: return this
        val address = url.substringAfter("://")
        val host = address.substringBefore('/')
        return HttpRequest(
            method = method,
            url = server + address.removePrefix(host),
            headers = headers + ("Host" to host),
            body = body,
            patience = patience,
            onProtocol = onProtocol,
        )
    }
}
