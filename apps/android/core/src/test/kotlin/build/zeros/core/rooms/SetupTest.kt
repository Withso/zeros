package build.zeros.core.rooms

import build.zeros.core.CloudFailure
import build.zeros.core.FakeSavedReads
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceSetup
import build.zeros.core.WorkspaceState
import build.zeros.core.auth.AccountKey
import build.zeros.core.changes.WorkspaceComputer
import build.zeros.core.pulls.AgentJob
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

@OptIn(ExperimentalCoroutinesApi::class)
class SetupTest {
    /** A phone in one workspace, with the computer behind it. */
    private class Phone(
        private val test: TestScope,
        first: Workspace,
    ) : WorkspaceComputer {
        val saved = FakeSavedReads()
        val workspace = MutableStateFlow(first)
        var answer = """{"hasCommand":true,"command":"pnpm install","state":"running","log":"","truncated":false}"""
        var failure: CloudFailure? = null
        var isSilent = false

        /** For each request whether it wanted the output. */
        val asked = mutableListOf<Boolean>()
        val jobs = mutableListOf<AgentJob>()
        val rerunRequests = mutableListOf<JsonObject>()
        private var scope: CoroutineScope = test.backgroundScope + SupervisorJob()
        lateinit var setup: Setup
        val state get() = setup.state.value

        init {
            start()
        }

        fun start() {
            scope.cancel()
            scope = test.backgroundScope + SupervisorJob()
            val address = checkNotNull(workspace.value.address)
            val repairs =
                SetupRepairs(ACCOUNT, address, workspace.value.repository, saved, scope, CLOCK) { _, _ -> true }
            setup = Setup(ACCOUNT, address, workspace, this, repairs, scope)
            test.runCurrent()
        }

        fun hears(next: Workspace) {
            workspace.value = next
            test.runCurrent()
        }

        fun shows(what: suspend Setup.() -> Unit): Job {
            val screen = test.backgroundScope.launch { setup.what() }
            test.runCurrent()
            return screen
        }

        suspend fun repairs(send: suspend (AgentJob) -> Boolean = { jobs.add(it) }) =
            setup.repair("chat", { Room("chat", "Working rows") }, send)

        override suspend fun ask(
            name: String,
            fields: JsonObject,
        ): JsonElement {
            if (name == "workspace.rerunSetup") {
                rerunRequests += fields
                failure?.let { throw it }
                return WireJson.parseToJsonElement(answer)
            }
            assertEquals("workspace.setupInfo", name)
            assertEquals(workspace.value.id, fields["workspaceId"]?.jsonPrimitive?.content)
            asked += fields["omitLog"].toString() == "false"
            if (isSilent) awaitCancellation()
            failure?.let { throw it }
            return WireJson.parseToJsonElement(answer)
        }
    }

    @Test
    fun `a lost setup reply retries the same attempt and never replaces a newer result`() =
        runTest {
            val failed = workspace("failed")
            val phone = Phone(this, failed)
            val first = checkNotNull(phone.state.run?.startedAt)
            phone.failure = CloudFailure(CloudFailure.Reason.Unreachable)
            phone.setup.rerun(first)
            assertEquals(2, phone.rerunRequests.size)
            assertEquals(SetupState.Retry.Failed, phone.state.retry)
            assertTrue(phone.state.needsCard)
            phone.answer = """{"startedAt":${STARTED + 1}}"""
            phone.failure = null
            phone.setup.rerun(first)
            val attempts = phone.rerunRequests
            assertEquals(3, attempts.size)
            assertTrue(attempts.all { it == attempts.first() })
            assertEquals(STARTED.toString(), attempts.first()["expectedStartedAt"].toString())
            assertEquals(failed.repository, attempts.first()["repository"]?.jsonPrimitive?.content)
            assertEquals(SetupRun.State.Running, phone.state.run?.state)
            phone.hears(workspace("failed", exitCode = 2))
            assertEquals(SetupRun.State.Running, phone.state.run?.state)
            phone.hears(workspace("succeeded", startedAt = STARTED + 1))
            phone.setup.rerun(first)
            assertEquals(3, attempts.size)
            assertFalse(phone.state.needsCard)
        }

    @Test
    fun `refusal cannot launch a repair or mark setup successful`() =
        runTest {
            for (code in listOf("SETUP_BUSY", "SETUP_CHANGED")) {
                val phone = Phone(this, workspace("failed"))
                phone.failure = CloudFailure(CloudFailure.Reason.Refused, code = code)
                phone.setup.rerun(checkNotNull(phone.state.run?.startedAt)) { error("Unexpected repair") }
                assertEquals(if (code == "SETUP_BUSY") SetupState.Retry.Failed else null, phone.state.retry)
                assertTrue(phone.jobs.isEmpty())
                assertTrue(phone.state.needsCard)
            }
        }

    private fun workspace(
        setup: String,
        state: WorkspaceState = WorkspaceState.Running,
        exitCode: Int? = null,
        reason: String? = null,
        startedAt: Long = STARTED,
    ) = ownWorkspace(state).copy(
        setup =
            WorkspaceSetup(setup, exitCode, reason, startedAt, (startedAt + 48_000).takeUnless { setup == "running" }),
    )

    private val unreachable = CloudFailure(CloudFailure.Reason.Unreachable)

    @Test
    fun `without a setup nothing is said and nothing is asked`() =
        runTest {
            val phone = Phone(this, ownWorkspace())
            phone.shows { stayCurrent() }

            assertEquals(null, phone.state.run)
            assertFalse(phone.state.needsCard)
            assertTrue(phone.asked.isEmpty())
        }

    @Test
    fun `what runs is asked once, and without the output`() =
        runTest {
            val phone = Phone(this, workspace("running"))
            assertTrue(phone.state.needsCard)
            assertNull(phone.state.command)
            phone.shows { stayCurrent() }
            advanceTimeBy(600.seconds)

            assertEquals("pnpm install", phone.state.command)
            assertEquals(listOf(false), phone.asked)
        }

    @Test
    fun `a computer that doesn't answer yet is asked again, slower each time`() =
        runTest {
            val phone = Phone(this, workspace("running"))
            phone.failure = unreachable
            phone.shows { stayCurrent() }
            advanceTimeBy(36.seconds)
            assertEquals(4, phone.asked.size)

            phone.failure = null
            advanceTimeBy(60.seconds)
            assertEquals("pnpm install", phone.state.command)
            assertEquals(5, phone.asked.size)
            assertNull(phone.state.failure)
        }

    @Test
    fun `only a computer that is awake and may be asked is asked`() =
        runTest {
            val awake = workspace("failed", exitCode = 1)
            val phone = Phone(this, awake.copy(state = ServerValue.Known(WorkspaceState.Stopped)))
            phone.shows { stayCurrent() }
            phone.shows { followOutput() }
            assertTrue(phone.state.needsCard)
            assertFalse(phone.state.isReadable)
            assertEquals(DetailsState.Asleep, phone.state.workspace)
            phone.hears(awake.copy(readOnly = true))
            assertTrue(phone.state.needsCard)
            assertTrue(phone.asked.isEmpty())

            phone.hears(awake)
            assertEquals(setOf(false, true), phone.asked.toSet())
            assertEquals("pnpm install", phone.state.command)
        }

    @Test
    fun `the output is read every moment while it runs, and once more at the end`() =
        runTest {
            val phone = Phone(this, workspace("running"))
            phone.answer = answer("running", "one\\r\\ntwo\\r\\n")
            phone.shows { followOutput() }
            assertEquals(listOf("one", "two"), phone.state.output?.lines)
            advanceTimeBy(1_801.milliseconds)
            assertEquals(3, phone.asked.size)

            phone.answer = answer("passed", "one\\r\\ntwo\\r\\nthree\\r\\n")
            advanceTimeBy(60.seconds)
            assertEquals(4, phone.asked.size)
            assertEquals(listOf("one", "two", "three"), phone.state.output?.lines)
            // The document says it a moment later.
            assertEquals(SetupRun.State.Succeeded, phone.state.run?.state)
            assertFalse(phone.state.needsCard)
            phone.hears(phone.workspace.value.copy(branch = "other"))
            assertEquals(SetupRun.State.Succeeded, phone.state.run?.state)
        }

    @Test
    fun `an open output follows the next document after a failure`() =
        runTest {
            val phone = Phone(this, workspace("failed"))
            phone.answer = answer("failed", "first")
            phone.shows { followOutput() }
            assertEquals(listOf("first"), phone.state.output?.lines)

            phone.answer = answer("passed", "second")
            phone.hears(workspace("succeeded", startedAt = STARTED + 1))
            assertEquals(listOf("second"), phone.state.output?.lines)
            assertFalse(phone.state.needsCard)
        }

    @Test
    fun `nothing is read once the output is closed`() =
        runTest {
            val phone = Phone(this, workspace("running"))
            phone.shows { followOutput() }.cancelAndJoin()
            advanceTimeBy(60.seconds)

            assertEquals(1, phone.asked.size)
        }

    @Test
    fun `output that can't be read keeps what was there, says so and comes back`() =
        runTest {
            val phone = Phone(this, workspace("running"))
            phone.answer = answer("running", "one")
            phone.shows { followOutput() }
            phone.failure = unreachable
            advanceTimeBy(1.seconds)
            assertEquals(unreachable, phone.state.failure)
            assertEquals(listOf("one"), phone.state.output?.lines)

            phone.failure = null
            phone.setup.readAgain()
            runCurrent()
            assertNull(phone.state.failure)
        }

    @Test
    fun `a refusal isn't asked about again by itself`() =
        runTest {
            val phone = Phone(this, workspace("running"))
            phone.failure = CloudFailure(CloudFailure.Reason.Refused, 409, "workspace_read_only")
            phone.shows { followOutput() }
            phone.shows { stayCurrent() }
            advanceTimeBy(600.seconds)

            assertEquals(2, phone.asked.size)
            assertNotNull(phone.state.failure)
        }

    @Test
    fun `an answer that means nothing is a failure`() =
        runTest {
            val phone = Phone(this, workspace("failed"))
            phone.answer = "[]"
            phone.shows { followOutput() }

            assertEquals(CloudFailure.Reason.Unreadable, phone.state.failure?.reason)
        }

    @Test
    fun `the end of a run is told with its reason`() =
        runTest {
            val phone = Phone(this, workspace("failed", exitCode = 1))
            val run = assertNotNull(phone.state.run)
            assertEquals(1, run.exitCode)
            assertEquals(Duration.ofSeconds(48), run.took)

            phone.hears(workspace("failed", reason = "timed_out"))
            assertEquals(SetupRun.Reason.TimedOut, phone.state.run?.reason)
            phone.hears(workspace("failed", reason = "script_refused"))
            assertEquals(SetupRun.Reason.ScriptRefused, phone.state.run?.reason)
            phone.hears(workspace("failed", reason = "source_changed"))
            assertEquals(SetupRun.Reason.SourceChanged, phone.state.run?.reason)
            phone.hears(workspace("failed", reason = "a new reason"))
            assertNull(phone.state.run?.reason)
            assertTrue(phone.state.needsCard)
            phone.hears(workspace("interrupted"))
            assertTrue(phone.state.needsCard)
            phone.hears(workspace("succeeded"))
            assertFalse(phone.state.needsCard)
            phone.hears(workspace("a new state"))
            assertNull(phone.state.run)
        }

    @Test
    fun `a computer that stopped in the middle doesn't run its setup any more`() =
        runTest {
            val phone = Phone(this, workspace("running"))
            assertEquals(SetupRun.State.Running, phone.state.run?.state)

            phone.hears(workspace("running", WorkspaceState.Stopped))
            assertEquals(SetupRun.State.Interrupted, phone.state.run?.state)
        }

    @Test
    fun `an archived workspace says nothing about its setup`() =
        runTest {
            val phone = Phone(this, workspace("failed", WorkspaceState.Stopped).copy(archivedAt = ARCHIVED))

            assertFalse(phone.state.needsCard)
            assertNotNull(phone.state.run)
        }

    @Test
    fun `an agent gets the job with the last lines, and the card stays after reopening`() =
        runTest {
            val phone = Phone(this, workspace("failed", exitCode = 1))
            phone.answer = answer("failed", "ERR no lockfile\\r\\n")
            phone.repairs()

            val text = phone.jobs.single().text
            assertTrue("```\npnpm install\n```" in text)
            assertTrue("Last 1 line of the setup log:\n```\nERR no lockfile\n```" in text)
            assertEquals(SetupState.Repair.Given, phone.state.repair)
            assertTrue(phone.state.needsCard)
            runCurrent()

            phone.start()
            assertTrue(phone.state.needsCard)
            assertEquals(SetupState.Repair.Given, phone.state.repair)
            phone.repairs()
            assertEquals(1, phone.jobs.size)
            phone.hears(workspace("succeeded", startedAt = STARTED + 1))
            assertFalse(phone.state.needsCard)
            // A workspace that was made anew has a setup of its own.
            phone.hears(workspace("failed", startedAt = STARTED + 2))
            assertTrue(phone.state.needsCard)
        }

    @Test
    fun `a saved assignment belongs only to that repository even with identical start times`() =
        runTest {
            val first = workspace("failed")
            val phone = Phone(this, first)
            phone.repairs()
            runCurrent()

            val address = checkNotNull(first.address)

            fun read() =
                SetupRepairs(ACCOUNT, address, first.repository, phone.saved, backgroundScope, CLOCK) { _, _ -> true }
            val assignments = read()
            assertEquals(STARTED.toString(), assignments.last(first.repository))
            assertNull(assignments.last("example/tools"))
            assignments.remember("example/tools", STARTED.toString())
            runCurrent()

            val reopened = read()
            assertEquals(STARTED.toString(), reopened.last(null))
            assertEquals(STARTED.toString(), reopened.last("example/tools"))
            assertNull(reopened.last("example/web"))
        }

    @Test
    fun `a job that didn't arrive leaves the card, and can be given again`() =
        runTest {
            val phone = Phone(this, workspace("failed"))
            phone.repairs { throw unreachable }
            assertEquals(SetupState.Repair.Failed, phone.state.repair)
            assertTrue(phone.state.needsCard)

            // The queue is full, for example.
            phone.repairs { false }
            assertEquals(SetupState.Repair.Failed, phone.state.repair)
            assertTrue(phone.state.needsCard)

            phone.repairs()
            assertEquals(1, phone.jobs.size)
            assertTrue(phone.state.needsCard)
        }

    @Test
    fun `an assignment waiting for output does not use the next setup`() =
        runTest {
            val phone = Phone(this, workspace("failed"))
            phone.isSilent = true
            val pending = backgroundScope.launch { phone.repairs() }
            runCurrent()
            assertEquals(SetupState.Repair.Sending, phone.state.repair)

            phone.hears(workspace("succeeded", startedAt = STARTED + 1))
            advanceTimeBy(6.seconds)
            pending.join()
            assertTrue(phone.jobs.isEmpty())
            assertFalse(phone.state.needsCard)
        }

    @Test
    fun `a second tap gives no second job`() =
        runTest {
            val phone = Phone(this, workspace("failed"))
            val arrives = CompletableDeferred<Unit>()
            val send: suspend (AgentJob) -> Boolean = {
                phone.jobs += it
                arrives.await()
                true
            }
            backgroundScope.launch { phone.repairs(send) }
            runCurrent()
            assertEquals(SetupState.Repair.Sending, phone.state.repair)
            phone.repairs(send)
            arrives.complete(Unit)
            runCurrent()

            assertEquals(1, phone.jobs.size)
            assertEquals(SetupState.Repair.Given, phone.state.repair)
        }

    @Test
    fun `the job doesn't wait for a computer that says nothing, and goes to one that sleeps`() =
        runTest {
            val phone = Phone(this, workspace("failed"))
            phone.isSilent = true
            phone.repairs()
            assertTrue("log is no longer available" in phone.jobs.single().text)

            val asleep = Phone(this, workspace("interrupted", WorkspaceState.Stopped))
            asleep.repairs()
            assertTrue(asleep.asked.isEmpty())
            assertTrue("interrupted before it finished" in asleep.jobs.single().text)
        }

    private fun answer(
        state: String,
        log: String,
    ) = """{"hasCommand":true,"command":"pnpm install","state":"$state","log":"$log","truncated":false}"""

    private companion object {
        val ACCOUNT = AccountKey("alpha", "me")
        val CLOCK: Clock = Clock.fixed(Instant.EPOCH, ZoneOffset.UTC)
        const val STARTED = 1_766_000_000_000
    }
}
