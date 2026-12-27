package build.zeros.core

import build.zeros.core.auth.exception
import build.zeros.core.home.HomePhone.Companion.id
import build.zeros.core.home.HomePhone.Companion.workspace
import kotlinx.coroutines.test.runTest
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/** How the machine of a workspace is asked to run. */
class CloudClientTest {
    private val requests = mutableListOf<HttpRequest>()

    private fun client(
        status: Int = 200,
        answer: () -> String,
    ) = CloudClient("https://api.example.com") {
        requests += it
        val response = HttpResponse(status, emptyMap(), answer().encodeToByteArray())
        if (status == 200) response else throw response.exception(Instant.EPOCH)
    }

    private fun client(workspace: Workspace) = client { WireJson.encodeToString(WorkspaceResponse(workspace)) }

    private fun Workspace.at(state: WorkspaceState) = copy(state = ServerValue.Known(state))

    @Test
    fun `a workspace is started with a body that is empty JSON`() =
        runTest {
            val starting = workspace("a").at(WorkspaceState.Starting)
            assertEquals(starting, client(starting).start(workspace("a").at(WorkspaceState.Stopped)))
            val request = requests.single()
            assertEquals("POST", request.method)
            assertEquals("https://api.example.com/v1/cloud-v2/workspaces/${id("a")}/start", request.url)
            assertEquals("application/json", request.headers["Content-Type"])
            assertEquals("{}", request.body?.decodeToString())
        }

    @Test
    fun `only a failure that the server can recover from has a route of its own`() =
        runTest {
            val client = client(workspace("a").at(WorkspaceState.Starting))
            val states = WorkspaceState.entries.map { ServerValue.Known(it) } + ServerValue.Unknown("newer")
            for (state in states) {
                for (recoverable in listOf(true, false, null)) {
                    requests.clear()
                    client.start(workspace("a").copy(state = state, recoverable = recoverable))
                    val isRecovery = state == ServerValue.Known(WorkspaceState.Failed) && recoverable == true
                    val action = if (isRecovery) "recover" else "start"
                    val request = requests.single()
                    assertEquals("https://api.example.com/v1/cloud-v2/workspaces/${id("a")}/$action", request.url)
                    assertEquals("{}", request.body?.decodeToString())
                }
            }
        }

    @Test
    fun `a machine that is just being stopped runs again after that`() =
        runTest {
            val stopping = workspace("a").at(WorkspaceState.Stopping)
            assertEquals(stopping, client(stopping).start(workspace("a").at(WorkspaceState.Running)))
            assertEquals(listOf("start", "restart"), requests.map { it.url.substringAfterLast('/') })
            assertEquals("{}", requests.last().body?.decodeToString())
        }

    @Test
    fun `a machine is never restarted only because the phone still thinks that it stops`() =
        runTest {
            val running = workspace("a").at(WorkspaceState.Running)
            assertEquals(running, client(running).start(workspace("a").at(WorkspaceState.Stopping)))
            assertEquals(listOf("start"), requests.map { it.url.substringAfterLast('/') })
        }

    @Test
    fun `an answer about another workspace is not used`() =
        runTest {
            val failure = assertFailsWith<CloudFailure> { client(workspace("b")).start(workspace("a")) }
            assertEquals(CloudFailure.Reason.Unreadable, failure.reason)
            val same = workspace("a").copy(id = id("a").uppercase())
            assertEquals(same, client(same).start(workspace("a")))
        }

    @Test
    fun `a machine that can't be helped is refused with the code of the server`() =
        runTest {
            val client = client(409) { """{"error":{"code":"workspace_not_recoverable"}}""" }
            val failure =
                assertFailsWith<CloudFailure> {
                    client.start(
                        workspace("a").at(WorkspaceState.Failed).copy(recoverable = true),
                    )
                }
            assertEquals(CloudFailure.Reason.Refused, failure.reason)
            assertEquals(409, failure.status)
            assertEquals("workspace_not_recoverable", failure.code)
        }
}
