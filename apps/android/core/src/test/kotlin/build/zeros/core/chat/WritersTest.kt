package build.zeros.core.chat

import build.zeros.core.CloudClient
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.FakeHistory.Companion.CHAT
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.io.IOException
import java.time.Clock
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.time.Duration.Companion.seconds

@OptIn(ExperimentalCoroutinesApi::class)
class WritersTest {
    /** A session in which several people write, and what a phone hears of them. */
    private class Shared(
        private val test: TestScope,
    ) {
        val history = FakeHistory()

        /** Who wrote each message, as the server knows it. */
        val senders = mutableMapOf<String, String>()
        val members = mutableListOf(ME to "Me", ANN to "Ann Lee")
        val asked = mutableListOf<List<String>>()
        var memberReads = 0
        var hold: CompletableDeferred<Unit>? = null
        var membersAvailable = true
        var isOnline = true

        private val client = CloudClient("https://api.example.com", ::send)
        private val chat =
            Chat(
                CHAT,
                client,
                KeptChats(AccountKey("alpha", ME), FakeSavedChats(), test.backgroundScope),
                test.backgroundScope,
                Clock.systemUTC(),
            )
        private val writers = Writers(CHAT.workspace.organizationId, ME, client, test.backgroundScope)
        var shown: Map<String, Writer>? = null
            private set

        suspend fun open() {
            chat.refresh()
            writers.of(chat).onEach { shown = it }.launchIn(test.backgroundScope)
            test.runCurrent()
        }

        suspend fun refresh() {
            chat.refresh()
            test.runCurrent()
        }

        fun person(sender: String?): String {
            history.add()
            val id = history.messages.last().id
            history.edit(history.messages.size - 1, """{"id":"$id","kind":"text","role":"user","text":"Hello"}""")
            if (sender != null) senders[id] = sender
            return id
        }

        private suspend fun send(request: HttpRequest): HttpResponse {
            if (request.url.endsWith("/members")) {
                memberReads++
                hold?.await()
                if (!membersAvailable) throw IOException()
                val all =
                    members.joinToString {
                        val (id, name) = it
                        """{"id":"$id","email":"$id@example.com","display_name":"$name","avatar_url":"https://a.example/$id","role":"member"}"""
                    }
                return reply("""{"members":[$all],"seats":{}}""")
            }
            val question = WireJson.decodeFromString<HistoryRequest>(checkNotNull(request.body).decodeToString())
            if (question.op != "messages.senders") return history.send(request)
            if (!isOnline) throw IOException()
            val ids = checkNotNull(question.params.userMessageIds)
            asked += ids
            val all = ids.joinToString { id -> "\"$id\":" + (senders[id]?.let { """{"userId":"$it"}""" } ?: "null") }
            return reply("""{"result":{"senders":{$all}}}""")
        }

        private fun reply(body: String) = HttpResponse(200, emptyMap(), body.encodeToByteArray())
    }

    private fun shared(test: suspend TestScope.(Shared) -> Unit) = runTest { test(Shared(this)) }

    @Test
    fun `the messages of others have their name, and one's own have none`() =
        shared { shared ->
            val mine = shared.person(ME)
            val hers = shared.person(ANN)
            shared.history.add(3)
            shared.open()
            assertEquals(
                mapOf(
                    mine to Writer(null, kind = Writer.Kind.Viewer),
                    hers to Writer("Ann Lee", "https://a.example/$ANN"),
                ),
                shared.shown,
            )
            // What the agent wrote is nobody's.
            assertEquals(2, shared.asked.single().size)
        }

    @Test
    fun `only new messages are asked for`() =
        shared { shared ->
            shared.person(ANN)
            shared.open()
            val next = shared.person(ANN)
            shared.refresh()
            assertEquals(listOf(next), shared.asked.last())
            shared.history.add(2)
            shared.refresh()
            assertEquals(2, shared.asked.size)
            assertEquals(1, shared.memberReads)
            assertEquals(2, shared.shown?.size)
        }

    @Test
    fun `someone new is looked for once, and someone who left has no name`() =
        shared { shared ->
            shared.person(ANN)
            shared.open()
            shared.members += BO to "Bo"
            val his = shared.person(BO)
            val gone = shared.person("gone")
            shared.refresh()
            assertEquals("Bo", shared.shown?.get(his)?.name)
            assertEquals(Writer(null), shared.shown?.get(gone))
            shared.person("gone")
            shared.refresh()
            assertEquals(2, shared.memberReads)
        }

    @Test
    fun `a message whose writer the server doesn't know stays without a name`() =
        shared { shared ->
            val id = shared.person(null)
            shared.open()
            assertEquals(mapOf(id to Writer(null, kind = Writer.Kind.NoReceipt)), shared.shown)
            shared.history.add()
            shared.refresh()
            assertEquals(1, shared.asked.size)
        }

    @Test
    fun `without an answer it is asked again later`() =
        shared { shared ->
            val hers = shared.person(ANN)
            shared.isOnline = false
            shared.open()
            assertEquals(mapOf(hers to Writer(null, kind = Writer.Kind.NoReceipt)), shared.shown)
            shared.isOnline = true
            advanceTimeBy(31.seconds)
            assertEquals(mapOf(hers to Writer("Ann Lee", "https://a.example/$ANN")), shared.shown)
        }

    @Test
    fun `each unfamiliar writer triggers one fresh lookup across pages`() =
        shared { shared ->
            shared.person(ANN)
            shared.open()
            val first = shared.person("gone")
            shared.refresh()
            val second = shared.person("left")
            shared.refresh()
            shared.person("gone")
            shared.person("left")
            shared.refresh()
            assertEquals(3, shared.memberReads)
            assertEquals(Writer(null), shared.shown?.get(first))
            assertEquals(Writer(null), shared.shown?.get(second))
        }

    @Test
    fun `a new look after the quiet interval catches a departure`() =
        shared { shared ->
            val hers = shared.person(ANN)
            shared.open()
            shared.members.removeAll { it.first == ANN }
            advanceTimeBy(181.seconds)
            shared.person(ANN)
            shared.refresh()
            assertEquals(2, shared.memberReads)
            assertEquals(Writer(null), shared.shown?.get(hers))
        }

    @Test
    fun `a second message from the new writer shares the pending directory read`() =
        shared { shared ->
            shared.person(ANN)
            shared.open()
            val reply = CompletableDeferred<Unit>()
            shared.hold = reply
            shared.members += BO to "Bo"
            val first = shared.person(BO)
            shared.refresh()
            val second = shared.person(BO)
            shared.refresh()
            assertEquals(Writer(null, kind = Writer.Kind.PendingName), shared.shown?.get(first))
            assertEquals(Writer(null, kind = Writer.Kind.PendingName), shared.shown?.get(second))
            reply.complete(Unit)
            runCurrent()
            assertEquals(2, shared.memberReads)
            assertEquals("Bo", shared.shown?.get(first)?.name)
            assertEquals("Bo", shared.shown?.get(second)?.name)
        }

    @Test
    fun `a failed directory read does not confirm a departure or block a different new writer`() =
        shared { shared ->
            val ann = shared.person(ANN)
            shared.open()
            shared.membersAvailable = false
            val first = shared.person("gone")
            shared.refresh()
            shared.person("gone")
            shared.refresh()
            assertEquals(Writer(null, kind = Writer.Kind.UnavailableName), shared.shown?.get(first))
            assertEquals("Ann Lee", shared.shown?.get(ann)?.name)
            assertEquals(2, shared.memberReads)
            shared.membersAvailable = true
            shared.members += BO to "Bo"
            val bo = shared.person(BO)
            shared.refresh()
            assertEquals(3, shared.memberReads)
            assertEquals(Writer(null), shared.shown?.get(first))
            assertEquals("Bo", shared.shown?.get(bo)?.name)
        }

    @Test
    fun `many messages are asked for in parts`() =
        shared { shared ->
            repeat(250) { shared.person(ANN) }
            shared.open()
            assertEquals(listOf(200, 50), shared.asked.map { it.size })
            assertEquals(250, shared.shown?.size)
        }

    private companion object {
        const val ME = "me"
        const val ANN = "ann"
        const val BO = "bo"
    }
}
