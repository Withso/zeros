package build.zeros.core.link

import build.zeros.core.CloudClient
import build.zeros.core.HttpRequest
import build.zeros.core.StreamTransport
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.Clock
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.time.Duration.Companion.seconds

/** With real threads: screens and askers are on others than the link. */
class LinkThreadsTest {
    /** Answers each request with what it asked for. */
    private val echo =
        object : StreamTransport {
            override fun lines(request: HttpRequest): Flow<String> = error("not here")

            override fun messages(
                request: HttpRequest,
                subprotocol: String,
                outgoing: ReceiveChannel<String>,
            ): Flow<String> =
                flow {
                    emit("""{"type":"ENGINE_READY","instanceId":"one"}""")
                    for (text in outgoing) {
                        val asked = LinkPhone.json(text)
                        val (id, value) = asked.text("id") to asked.text("value")
                        if (value == null) continue
                        emit("""{"type":"AGENT_QUESTION_REQUEST","questionId":"$value"}""")
                        emit("""{"type":"WORKSPACE_RESPONSE","requestId":"$id","result":$value}""")
                    }
                }
        }

    @Test
    fun `many askers and screens on many threads get what is theirs`() =
        runBlocking {
            val machine = FakeWorkspace()
            val scope = CoroutineScope(Dispatchers.Default.limitedParallelism(1) + SupervisorJob())
            val client = CloudClient("https://api.example.com", machine::send)
            val link = WorkspaceConnection("one", client, echo, scope, Clock.systemUTC())
            withTimeout(20.seconds) {
                coroutineScope {
                    val screens = List(20) { launch(Dispatchers.IO) { link.stayOpen("chat-$it", "claude") } }
                    val answers =
                        List(ASKERS) { number ->
                            async(Dispatchers.IO) {
                                link.ask("ASK", JsonObject(mapOf("value" to JsonPrimitive(number)))).toString()
                            }
                        }
                    assertEquals(List(ASKERS) { "$it" }, answers.awaitAll())
                    val told =
                        List(20) {
                            async(Dispatchers.IO) {
                                val open = mutableSetOf<String>()
                                link.frames.first { frame ->
                                    frame.fields.text("questionId")?.let(open::add)
                                    open.size == ASKERS
                                }
                                open.size
                            }
                        }
                    assertEquals(List(20) { ASKERS }, told.awaitAll())
                    screens.forEach { it.cancel() }
                }
                assertEquals(1, machine.asked.size)
                scope.cancel()
                link.state.first { it == LinkState.Closed }
            }
        }

    private companion object {
        const val ASKERS = 500
    }
}
