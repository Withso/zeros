package build.zeros.core.live

import build.zeros.core.HttpRequest
import build.zeros.core.StreamTransport
import build.zeros.core.WireJson
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.consumeAsFlow
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** The server's side of every connection that was opened, one after the other. */
internal class FakeStreams : StreamTransport {
    class Connection(
        val request: HttpRequest,
        private val outgoing: ReceiveChannel<String>? = null,
    ) {
        val incoming = Channel<String>(Channel.UNLIMITED)
        var isOpen = true

        fun send(vararg texts: String) = texts.forEach { incoming.trySend(it) }

        /** One event of the account, with its lines. */
        fun event(
            name: String,
            data: String,
            id: Long? = null,
        ) = send(*listOfNotNull(id?.let { "id: $it" }, "event: $name", "data: $data", "").toTypedArray())

        fun end(cause: Throwable? = null) = incoming.close(cause)

        /** What the app sent since the last look. */
        fun received(): List<JsonObject> =
            generateSequence { outgoing?.tryReceive()?.getOrNull() }
                .map { WireJson.parseToJsonElement(it) as JsonObject }
                .toList()
    }

    val events = mutableListOf<Connection>()
    val sockets = mutableListOf<Connection>()

    /** What the next connections answer instead of opening. */
    val refusals = mutableListOf<Exception>()

    override fun lines(request: HttpRequest): Flow<String> = connection(events) { Connection(request) }

    override fun messages(
        request: HttpRequest,
        subprotocol: String,
        outgoing: ReceiveChannel<String>,
    ): Flow<String> {
        check(subprotocol == "zeros.cloud.v2.account-stream.v1")
        return connection(sockets) { Connection(request, outgoing) }
    }

    private fun connection(
        all: MutableList<Connection>,
        open: () -> Connection,
    ): Flow<String> =
        flow {
            val connection = open()
            all += connection
            refusals.removeFirstOrNull()?.let {
                connection.isOpen = false
                throw it
            }
            try {
                emitAll(connection.incoming.consumeAsFlow())
            } finally {
                connection.isOpen = false
            }
        }
}

internal fun JsonObject.text(name: String): String? = (get(name) as? JsonPrimitive)?.content
