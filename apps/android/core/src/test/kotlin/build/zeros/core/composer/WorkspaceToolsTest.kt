package build.zeros.core.composer

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.Placement
import build.zeros.core.WorkspaceAddress
import build.zeros.core.chat.ChatAddress
import build.zeros.core.link.LinkState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.seconds

@OptIn(ExperimentalCoroutinesApi::class)
class WorkspaceToolsTest {
    private val address = WorkspaceAddress(Placement.Cloud, "org", "workspace")
    private val chat = ChatAddress(address, "chat")
    private val worker = ToolsOfAgent()
    private val live = MutableStateFlow<ChatTools?>(null)
    private val requests = mutableListOf<HttpRequest>()
    private var answer: suspend () -> String = { TOOLS }
    private val client =
        CloudClient("https://api.example.com") {
            requests += it
            HttpResponse(200, emptyMap(), answer().encodeToByteArray())
        }
    private var chats = listOf("chat")
    private val tools = WorkspaceTools(client, address) { chats }
    private var shown = ChatTools.State()
    private val names get() = shown.tools?.map { it.name }

    private fun TestScope.watch(source: WorkspaceTools = tools) =
        backgroundScope.launch { source.follow(live, worker.state) { shown = it } }.also { runCurrent() }

    private fun TestScope.running() {
        live.value = ChatTools(worker, chat, "codex", backgroundScope)
    }

    @Test
    fun `inventory is an opted in read of a saved chat and never gives controls or counts`() =
        runTest {
            chats = listOf("Docs a/b")
            watch()
            val request = requests.single()
            assertEquals("GET", request.method)
            assertEquals(
                "https://api.example.com/v1/cloud-v2/workspaces/workspace/chats/Docs%20a%2Fb/tools",
                request.url,
            )
            assertEquals("1", request.headers["X-Zeros-Team-Sharing"])
            assertTrue("chat-tools-v1" in request.headers.getValue("X-Zeros-Client-Features").split(", "))
            assertNull(request.body)
            assertEquals(listOf("signin", "checked", "mine", "new", "shared"), names)
            val rows = shown.tools!!
            assertEquals(listOf("SignIn", "NotVerified", "NotVerified", "Unknown", "Off"), rows.map { it.state.name })
            assertTrue(rows.none { it.canSwitch || it.count != null })
            assertFalse(rows.last().isOn)
            assertFalse(rows.first().canSignIn)
        }

    @Test
    fun `both start together and a partial empty list does not displace the server`() =
        runTest {
            running()
            worker.answers = CompletableDeferred()
            worker.answer = """{"state":"partial","entries":[]}"""
            watch()
            assertTrue(worker.asked.isNotEmpty())
            assertEquals("signin", names?.first())
            worker.answers.complete(Unit)
            runCurrent()
            assertEquals("signin", names?.first())
            worker.answer = LIVE
            advanceTimeBy(5.seconds)
            runCurrent()
            assertEquals(listOf("Broken", "Login", "available", "Disabled", "Excluded"), names)
            worker.answer = """{"state":"ready","entries":[]}"""
            advanceTimeBy(5.seconds)
            runCurrent()
            assertEquals(emptyList(), names)
            assertEquals(1, requests.size)
        }

    @Test
    fun `live wins even when the server answers last and remains while asleep`() =
        runTest {
            running()
            val gate = CompletableDeferred<String>()
            answer = { gate.await() }
            watch()
            assertEquals(listOf("Figma", "Linear"), names)
            gate.complete(TOOLS)
            runCurrent()
            worker.state.value = LinkState.Asleep
            advanceTimeBy(20.seconds)
            runCurrent()
            assertEquals(listOf("Figma", "Linear"), names)
            assertEquals(1, requests.size)
        }

    @Test
    fun `a live agent joins an open sheet and the server is read once per opening`() =
        runTest {
            worker.state.value = LinkState.Asleep
            val sheet = watch()
            running()
            runCurrent()
            assertEquals("signin", names?.first())
            assertTrue(worker.asked.isEmpty())
            worker.state.value = LinkState.Open
            runCurrent()
            assertEquals("Figma", names?.first())
            sheet.cancel()
            watch()
            assertEquals(2, requests.size)
        }

    @Test
    fun `only a missing chat or route waits for a first message and closed chats count`() =
        runTest {
            chats = emptyList()
            watch().cancel()
            assertTrue(shown.waitsForAgent)
            assertTrue(requests.isEmpty())
            chats = listOf("gone", "closed")
            answer = { throw CloudFailure(CloudFailure.Reason.Refused, 404) }
            watch().cancel()
            assertTrue(shown.waitsForAgent)
            assertEquals(2, requests.size)
            answer = {
                if (requests.last().url.endsWith("/gone/tools")) throw CloudFailure(CloudFailure.Reason.Refused, 404)
                """{"tools":[]}"""
            }
            watch()
            assertEquals(emptyList(), names)
            assertFalse(shown.waitsForAgent)
        }

    @Test
    fun `failure needs both sources and the most recent list survives offline only for this reader`() =
        runTest {
            running()
            worker.failure = CloudFailure(CloudFailure.Reason.Unreachable)
            answer = { throw IOException() }
            watch().cancel()
            assertTrue(shown.hasFailed)
            answer = { TOOLS }
            watch().cancel()
            assertFalse(shown.hasFailed)
            answer = { throw IOException() }
            watch().cancel()
            assertEquals("signin", names?.first())
            assertFalse(shown.hasFailed)
            watch(WorkspaceTools(client, address) { chats }).cancel()
            assertTrue(shown.hasFailed)
            assertNull(names)
            tools.forget()
            watch()
            assertNull(names)
        }

    @Test
    fun `a refused reader loses the previous list`() =
        runTest {
            watch().cancel()
            answer = { throw CloudFailure(CloudFailure.Reason.Refused, 403) }
            watch().cancel()
            assertNull(names)
            assertTrue(shown.hasFailed)
            answer = { throw IOException() }
            watch()
            assertNull(names)
        }

    @Test
    fun `an old chat cannot answer for a new one or overwrite its offline list`() =
        runTest {
            val gate = CompletableDeferred<String>()
            answer = { withContext(NonCancellable) { gate.await() } }
            val first = watch()
            first.cancel()
            chats = listOf("next")
            answer = { """{"tools":[]}""" }
            watch().cancel()
            gate.complete(TOOLS)
            runCurrent()
            answer = { throw IOException() }
            watch()
            assertEquals(emptyList(), names)
        }

    @Test
    fun `live keys use the saved extension and only an HTTPS page opens`() =
        runTest {
            val id = "33333333-3333-4333-8333-333333333333"
            val key = "Team_docs_" + id.replace("-", "")
            worker.answer = """{"state":"ready","entries":[{"id":"$key","name":"Docs","status":"needs-auth"}]}"""
            running()
            watch()
            val tool = shown.tools!!.single()
            val config = """{"auth":"oauth"}"""
            answer = {
                if (requests.last().method == "GET") {
                    """{"extensions":[{"id":"$id","revision":3,"config":$config}]}"""
                } else {
                    """{"authorizationUrl":"http://example.com/not-secure"}"""
                }
            }
            val failure = kotlin.test.assertFailsWith<CloudFailure> { tools.signIn(tool) }
            assertEquals(CloudFailure.Reason.Unreadable, failure.reason)
            val body = requests.last().body!!.decodeToString()
            assertTrue(body.contains(""""extensionId":"$id""""))
            assertTrue(body.contains(""""expectedRevision":3"""))
        }

    @Test
    fun `a failed live refresh keeps the live rows even offline`() =
        runTest {
            running()
            val sheet = watch()
            worker.failure = CloudFailure(CloudFailure.Reason.Unreachable)
            advanceTimeBy(6.seconds)
            runCurrent()
            assertEquals(listOf("Figma", "Linear"), names)
            sheet.cancel()
            answer = { throw IOException() }
            watch()
            assertEquals(listOf("Figma", "Linear"), names)
        }

    @Test
    fun `the live list respects a sign in restriction in either order`() =
        runTest {
            running()
            val gate = CompletableDeferred<String>()
            answer = { gate.await() }
            val sheet = watch()
            val restricted = """{"tools":[{"id":"figma","name":"Design","state":"needs-auth","canSignIn":false}]}"""
            gate.complete(restricted)
            runCurrent()
            assertEquals("Figma", names?.first())
            assertFalse(shown.tools!!.first().canSignIn)
            sheet.cancel()
            watch()
            assertEquals("Figma", names?.first())
            assertFalse(shown.tools!!.first().canSignIn)
        }

    @Test
    fun `a new read can restore permission after a refusal`() =
        runTest {
            running()
            val sheet = watch()
            answer = { throw CloudFailure(CloudFailure.Reason.Refused, 403) }
            kotlin.test.assertFailsWith<CloudFailure> { tools.signIn(shown.tools!!.first()) }
            runCurrent()
            assertFalse(shown.tools!!.first().canSignIn)
            sheet.cancel()
            answer = { """{"tools":[{"id":"figma","name":"Figma","state":"needs-auth","canSignIn":true}]}""" }
            watch()
            assertTrue(shown.tools!!.first().canSignIn)
        }

    @Test
    fun `a refused sign in leaves a hint without an action`() =
        runTest {
            running()
            watch()
            val signIn = shown.tools!!.first()
            assertTrue(signIn.canSignIn)
            answer = { throw CloudFailure(CloudFailure.Reason.Refused, 403) }
            kotlin.test.assertFailsWith<CloudFailure> { tools.signIn(signIn) }
            runCurrent()
            assertFalse(shown.tools!!.first().canSignIn)
            advanceTimeBy(6.seconds)
            runCurrent()
            assertFalse(shown.tools!!.first().canSignIn)
        }

    @Test
    fun `no live or server reply survives lost access`() =
        runTest {
            val gate = CompletableDeferred<String>()
            worker.answers = CompletableDeferred()
            answer = { gate.await() }
            running()
            watch()
            tools.forget()
            gate.complete(TOOLS)
            worker.answers.complete(Unit)
            runCurrent()
            assertNull(names)
            live.value = null
            answer = { throw IOException() }
            watch()
            assertNull(names)
        }

    @Test
    fun `old live rows give way to the next visit while asleep`() =
        runTest {
            running()
            watch().cancel()
            worker.state.value = LinkState.Asleep
            watch().cancel()
            assertEquals("Figma", names?.first())
            live.value = null
            worker.state.value = LinkState.Opening
            watch().cancel()
            assertEquals("Figma", names?.first())
            tools.arrive()
            watch()
            assertEquals("signin", names?.first())
        }

    private companion object {
        const val TOOLS = """{"tools":[
          {"id":"a","name":"mine","state":"unknown","enabled":true,"observedAt":null,
          "canToggle":false,"canRetry":false},
          {"id":"b","name":"shared","state":"off","enabled":false,"observedAt":null,
          "canToggle":false,"canRetry":false},
          {"id":"c","name":"signin","state":"needs-auth","enabled":true,"canSignIn":false,"canToggle":true},
          {"id":"d","name":"checked","state":"stale","lastState":"connected","observedAt":1767323045000,"toolCount":4},
          {"id":"e","name":"new","state":"future","canToggle":true,"canRetry":true}
        ]}"""
        const val LIVE = """{"state":"ready","entries":[
          {"name":"Excluded","status":"excluded"},{"name":"Disabled","status":"disabled"},
          {"name":"available","status":"connected"},{"name":"Login","status":"needs-auth"},
          {"name":"Broken","status":"error"}
        ]}"""
    }
}
