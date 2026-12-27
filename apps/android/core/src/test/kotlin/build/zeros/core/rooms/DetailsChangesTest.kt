package build.zeros.core.rooms

import build.zeros.core.CloudClient
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceResponse
import build.zeros.core.WorkspaceState
import build.zeros.core.auth.exception
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.io.IOException
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class DetailsChangesTest {
    private val asked = mutableListOf<String>()
    private val heard = mutableListOf<Workspace>()
    private var answer = answer(WorkspaceState.Starting)
    private var refusal: HttpResponse? = null
    private var isOnline = true
    private val hold = CompletableDeferred<Unit>().apply { complete(Unit) }
    private var arrives = hold

    private fun answer(state: WorkspaceState) = WireJson.encodeToString(WorkspaceResponse(ownWorkspace(state)))

    private suspend fun send(request: HttpRequest): HttpResponse {
        asked += "${request.method} ${request.url.substringAfterLast('/')} ${request.body?.decodeToString()}"
        arrives.await()
        if (!isOnline) throw IOException()
        refusal?.let { throw it.exception(Instant.EPOCH) }
        return HttpResponse(202, emptyMap(), answer.encodeToByteArray())
    }

    private fun TestScope.changes() =
        DetailsChanges(CloudClient("https://api.example.com", ::send), backgroundScope) { heard += it }

    @Test
    fun `each change has its own way to the server`() =
        runTest {
            val changes = changes()
            assertTrue(changes.make(DetailsChange.Archive, ownWorkspace()))
            assertTrue(changes.make(DetailsChange.Unarchive, ownWorkspace(WorkspaceState.Stopped)))
            assertTrue(changes.make(DetailsChange.Start, ownWorkspace(WorkspaceState.Stopped)))
            assertTrue(changes.make(DetailsChange.Start, ownWorkspace(WorkspaceState.Failed)))
            val failed = ownWorkspace(WorkspaceState.Failed).copy(recoverable = true)
            assertTrue(changes.make(DetailsChange.Start, failed))

            assertEquals(
                listOf("POST archive {}", "POST start {}", "POST start {}", "POST start {}", "POST recover {}"),
                asked,
            )
            assertEquals(5, heard.size)
            assertEquals(DetailsProgress(), changes.state.value)
        }

    @Test
    fun `a workspace that still stops comes back all the way`() =
        runTest {
            val changes = changes()
            answer = answer(WorkspaceState.Stopping)
            assertTrue(changes.make(DetailsChange.Archive, ownWorkspace()))
            assertEquals(listOf("POST archive {}"), asked)
            asked.clear()

            // Only the first of both would take the mark of the archive away, and leave it asleep.
            assertTrue(changes.make(DetailsChange.Unarchive, ownWorkspace(WorkspaceState.Stopping)))
            assertEquals(listOf("POST start {}", "POST restart {}"), asked)
            assertEquals(2, heard.size)
        }

    @Test
    fun `what went wrong stays until it was seen or tried again`() =
        runTest {
            val changes = changes()
            isOnline = false
            assertFalse(changes.make(DetailsChange.Archive, ownWorkspace()))
            assertEquals(DetailsChange.Archive, changes.state.value.failed)
            assertEquals(DetailsProblem.Unreachable, changes.state.value.problem)
            changes.forget()
            assertEquals(DetailsProgress(), changes.state.value)

            isOnline = true
            for ((answer, problem) in listOf(
                (409 to "workspace_unavailable") to DetailsProblem.TooEarly,
                (409 to "workspace_read_only") to DetailsProblem.NotAllowed,
                (403 to "forbidden") to DetailsProblem.NotAllowed,
                (409 to "something_new") to DetailsProblem.Other,
            )) {
                val (status, code) = answer
                val body = """{"error":{"code":"$code"}}""".encodeToByteArray()
                refusal = HttpResponse(status, emptyMap(), body)
                assertFalse(changes.make(DetailsChange.Archive, ownWorkspace()))
                assertEquals(problem, changes.state.value.problem, code)
            }
            refusal = null
            assertTrue(changes.make(DetailsChange.Archive, ownWorkspace()))
            assertEquals(DetailsProgress(), changes.state.value)
        }

    @Test
    fun `one change at a time, and it goes on without the screen`() =
        runTest {
            val changes = changes()
            arrives = CompletableDeferred()
            val screen = launch { changes.make(DetailsChange.Archive, ownWorkspace()) }
            runCurrent()
            assertEquals(DetailsChange.Archive, changes.state.value.running)
            assertFalse(changes.make(DetailsChange.Unarchive, ownWorkspace()))
            changes.forget()
            assertEquals(DetailsChange.Archive, changes.state.value.running)
            screen.cancelAndJoin()
            arrives.complete(Unit)
            runCurrent()

            assertEquals(1, heard.size)
            assertEquals(DetailsProgress(), changes.state.value)
        }

    @Test
    fun `what a menu asked for and didn't happen waits for a screen`() =
        runTest {
            val changes = changes()
            changes.ask(DetailsChange.Unarchive, ownWorkspace(WorkspaceState.Stopped))
            runCurrent()
            assertEquals(1, heard.size)
            assertNull(changes.missed.value)

            isOnline = false
            changes.ask(DetailsChange.Unarchive, ownWorkspace(WorkspaceState.Stopped))
            assertNull(changes.missed.value)
            runCurrent()
            assertEquals(DetailsChange.Unarchive, changes.missed.value)
            changes.forgetMissed()
            assertNull(changes.missed.value)
            assertEquals(DetailsProblem.Unreachable, changes.state.value.problem, "the details still say why")
        }

    @Test
    fun `an answer about another workspace changes nothing here`() =
        runTest {
            val changes = changes()
            answer = WireJson.encodeToString(WorkspaceResponse(ownWorkspace().copy(id = "other")))

            assertFalse(changes.make(DetailsChange.Archive, ownWorkspace()))
            assertEquals(DetailsProblem.Other, changes.state.value.problem)
            assertTrue(heard.isEmpty())
        }
}
