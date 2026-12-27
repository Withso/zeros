package build.zeros.core.pulls

import build.zeros.core.CloudClient
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.auth.exception
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

@OptIn(ExperimentalCoroutinesApi::class)
class RepositoryInstructionsTest {
    private val asked = mutableListOf<HttpRequest>()
    private var answer: suspend () -> HttpResponse = { reply("""{"repositoryId":"42","settings":{}}""") }

    private val instructions =
        RepositoryInstructions(
            "11111111-1111-4111-8111-111111111111",
            "withso/zeros",
            CloudClient("https://api.example.com") {
                asked += it
                answer()
            },
        )

    private fun reply(
        body: String,
        status: Int = 200,
    ) = HttpResponse(status, emptyMap(), body.encodeToByteArray())

    private fun refuse(
        status: Int,
        code: String,
    ): Nothing = throw reply("""{"error":{"code":"$code","message":"No."}}""", status).exception(FakeGithub.NOW)

    private suspend fun all() =
        listOf(instructions.createPullRequest(), instructions.resolveConflicts(), instructions.fixErrors())

    @Test
    fun `each job gets its own, all from one answer`() =
        runTest {
            answer = {
                reply(
                    """
                    {"repositoryId":"42","settings":{"review":{"agentId":"codex"}},"prompts":{
                    "create_pr":" Use the template.\n","code_review":"Be strict.","fix_errors":"Run pnpm lint.",
                    "resolve_merge_conflicts":"Never rebase."}}
                    """,
                )
            }
            repeat(2) {
                assertEquals(listOf<String?>("Use the template.", "Never rebase.", "Run pnpm lint."), all())
            }
            val request = asked.single()
            assertEquals("GET", request.method)
            assertEquals(
                "https://api.example.com/v1/cloud-v2/organizations/11111111-1111-4111-8111-111111111111" +
                    "/repository-behavior?repository=withso%2Fzeros",
                request.url,
            )
        }

    @Test
    fun `what isn't written is nothing, and what is new is no trouble`() =
        runTest {
            answer = {
                reply(
                    """
                    {"repositoryId":"42","later":[1],"prompts":{"create_pr":" ","fix_errors":null,
                    "write_tests":"Always.","resolve_merge_conflicts":"Never rebase."}}
                    """,
                )
            }
            assertEquals(listOf(null, "Never rebase.", null), all())
            assertEquals(1, asked.size)
        }

    @Test
    fun `an answer without any is kept as well`() =
        runTest {
            assertEquals(listOf(null, null, null), all())
            assertEquals(1, asked.size)
        }

    @Test
    fun `without an answer the job goes without, and the next one asks again`() =
        runTest {
            val failures =
                listOf<suspend () -> HttpResponse>(
                    { refuse(404, "not_found") },
                    { refuse(422, "invalid_repository") },
                    { refuse(503, "unavailable") },
                    { throw IOException() },
                    { reply("<html>") },
                )
            for (failure in failures) {
                answer = failure
                assertNull(instructions.fixErrors())
            }
            assertEquals(failures.size, asked.size)
            answer = { reply("""{"prompts":{"fix_errors":"Run pnpm lint."}}""") }
            assertEquals("Run pnpm lint.", instructions.fixErrors())
        }

    @Test
    fun `whoever comes while it is read waits for the same answer`() =
        runTest {
            val hold = CompletableDeferred<HttpResponse>()
            answer = { hold.await() }
            // The first one goes away before it has an answer, and takes its request along.
            val first = launch { instructions.fixErrors() }
            val others =
                listOf(async { instructions.fixErrors() }, async { instructions.resolveConflicts() })
            runCurrent()
            assertEquals(1, asked.size)
            first.cancel()
            runCurrent()
            assertEquals(2, asked.size)
            hold.complete(reply("""{"prompts":{"fix_errors":"Run pnpm lint."}}"""))
            assertEquals(listOf("Run pnpm lint.", null), others.awaitAll())
            assertEquals(2, asked.size)
        }
}
