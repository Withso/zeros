package build.zeros.core.chat

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.Fixtures
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.Placement
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What the app and the server say to each other about sessions, with the data the iPhone app is tested with. */
class HistoryTest {
    private val requests = mutableListOf<HttpRequest>()
    private val workspace =
        WorkspaceAddress(
            Placement.Cloud,
            "22222222-2222-4222-8222-222222222222",
            "44444444-4444-4444-8444-444444444444",
        )
    private val chat = ChatAddress(workspace, "chat-42")

    private fun client(answer: String) =
        CloudClient("https://api.example.com") {
            requests += it
            HttpResponse(200, emptyMap(), Fixtures.text(answer).encodeToByteArray())
        }

    private fun assertSent(name: String) {
        val request = requests.single()
        assertEquals("POST", request.method)
        assertEquals(
            "https://api.example.com/v1/cloud-v2/workspaces/${workspace.workspaceId}/history",
            request.url,
        )
        assertEquals("application/json", request.headers["Content-Type"])
        assertEquals(Fixtures.json(name), WireJson.parseToJsonElement(checkNotNull(request.body).decodeToString()))
    }

    @Test
    fun `the sessions of a workspace`() =
        runTest {
            val list = client("history-chats-list-response").chats(workspace)
            assertSent("history-chats-list-request")
            assertEquals(
                ChatList(listOf(ChatSummary("chat-42", "Example", ChatSize(8, 2))), listOf("chat-deleted")),
                list,
            )
        }

    @Test
    fun `a session names what it ran with last, as far as the server knows`() {
        fun ran(fields: String): List<String?> {
            val chat = WireJson.decodeFromString<ChatSummary>("""{"id":"chat-42","title":"Example"$fields}""")
            return listOf(chat.agentId, chat.model, chat.effort, chat.permissionMode)
        }
        assertEquals(
            listOf("claude", "opus", "high", "plan"),
            ran(""","agentId":"claude","model":"opus","effort":"high","permissionMode":"plan","fast":false"""),
        )
        assertEquals(listOf(null, null, null, null), ran(""))
        assertEquals(
            listOf("claude", null, null, null),
            ran(""","agentId":"claude","model":null,"effort":null,"permissionMode":null"""),
        )
    }

    @Test
    fun `a page of messages`() =
        runTest {
            val page = client("history-messages-range-response").messages(chat, 1..2)
            assertSent("history-messages-range-request")
            assertTrue(page.isWhole)
            val transcript = checkNotNull(Transcript.of(page))
            assertEquals(7, transcript.revision)
            assertEquals(listOf("answer", "follow-up"), transcript.messages.map { it.id })
            assertEquals("""{"role":"user","text":"Thanks"}""", transcript.messages.last().payload)
            assertEquals("question", transcript.opening?.id)
            assertEquals(HistoryState(3, "4"), transcript.historyState)
            assertFalse(transcript.isComplete)
        }

    @Test
    fun `the changes since a revision`() =
        runTest {
            val changes = client("history-messages-since-response").changes(chat, 5)
            assertSent("history-messages-since-request")
            assertFalse(changes.resync)
            assertEquals(5, changes.fromRevision)
            assertEquals(listOf(1), changes.rows?.map { it.index })

            val resync = client("history-messages-since-resync-response").changes(chat, 5)
            assertTrue(resync.resync)
            assertEquals(2, resync.messageCount)
            assertNull(resync.rows)
        }

    @Test
    fun `an answer about another workspace is not used`() =
        runTest {
            for (other in listOf(workspace.copy(workspaceId = "other"), workspace.copy(organizationId = "other"))) {
                val failure =
                    assertFailsWith<CloudFailure> { client("history-chats-list-response").chats(other) }
                assertEquals(CloudFailure.Reason.Unreadable, failure.reason)
            }
        }
}
