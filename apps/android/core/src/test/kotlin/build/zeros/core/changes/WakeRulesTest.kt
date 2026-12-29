package build.zeros.core.changes

import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceResponse
import build.zeros.core.WorkspaceState
import build.zeros.core.link.LinkState
import build.zeros.core.rooms.DetailsFailure
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

@OptIn(ExperimentalCoroutinesApi::class)
class WakeRulesTest {
    @Test
    fun `no field, null and a time stay apart, also when saved`() =
        runTest {
            val workspace = ChangesPhone(this).workspace.value
            val sent = WireJson.parseToJsonElement(WireJson.encodeToString(workspace)).jsonObject

            fun read(vararg more: Pair<String, JsonPrimitive>): String? {
                val read = WireJson.decodeFromJsonElement(Workspace.serializer(), JsonObject(sent + more))
                assertEquals(read, WireJson.decodeFromString(WireJson.encodeToString(read)))
                return read.wakesOnUseUntil
            }
            assertEquals(null, read())
            assertEquals("", read("wakesOnUseUntil" to JsonNull))
            assertEquals(TEN, read("wakesOnUseUntil" to JsonPrimitive(TEN)))
        }

    @Test
    fun `a server without the rules changes nothing`() =
        runTest {
            val phone = asleep(null)
            val sleep = phone.sleep()

            sleep.use()
            runCurrent()

            assertEquals(Wakefulness.Asleep, sleep.state.value)
            assertEquals(null, sleep.button.value)
            assertEquals(emptyList(), phone.posted)
        }

    @Test
    fun `with null tapping the field does nothing and the button wakes it`() =
        runTest {
            val phone = asleep("")
            phone.routes["start"] = { phone.startingReply() }
            val sleep = phone.sleep()

            sleep.use()
            runCurrent()
            assertEquals(Wakefulness.Asleep, sleep.button.value)
            assertEquals(emptyList(), phone.posted)

            sleep.start()
            runCurrent()
            assertEquals(Wakefulness.Starting, sleep.button.value)
            assertEquals(listOf("start"), phone.posted.map { it.first })
            phone.change { copy(state = ServerValue.Known(WorkspaceState.Running), updatedAt = LATER) }
            assertEquals(Wakefulness.Starting, sleep.button.value)
            phone.link.value = LinkState.Open
            runCurrent()
            assertEquals(null, sleep.button.value)
        }

    @Test
    fun `until the time using the field wakes it`() =
        runTest {
            val phone = asleep(TEN)
            phone.routes["start"] = { phone.startingReply() }
            val sleep = phone.sleep()
            assertEquals(null, sleep.button.value)

            advanceTimeBy(9.minutes)
            assertEquals(emptyList(), phone.posted, "looking never wakes it")
            sleep.use()
            sleep.use()
            runCurrent()

            assertEquals(Wakefulness.Starting, sleep.button.value)
            assertEquals(listOf("start"), phone.posted.map { it.first })
        }

    @Test
    fun `the button comes by itself when the time is over`() =
        runTest {
            val phone = asleep(TEN)
            val sleep = phone.sleep()

            advanceTimeBy(10.minutes)
            assertEquals(null, sleep.button.value)
            advanceTimeBy(1.seconds)

            assertEquals(Wakefulness.Asleep, sleep.button.value)
        }

    @Test
    fun `a tap just before the button came is not lost, a later one does nothing`() =
        runTest {
            for ((late, starts) in listOf(1.seconds to 1, 3.seconds to 0)) {
                val phone = asleep(TEN)
                phone.skip(10.minutes + late)
                val sleep = phone.sleep()

                sleep.use()
                runCurrent()

                assertEquals(starts, phone.posted.size, "$late late")
            }
        }

    @Test
    fun `the button is there soon after the phone itself slept`() =
        runTest {
            val phone = asleep(TEN)
            val sleep = phone.sleep()

            phone.skip(60.minutes)
            advanceTimeBy(31.seconds)

            assertEquals(Wakefulness.Asleep, sleep.button.value)
        }

    @Test
    fun `null alone never shows the button`() =
        runTest {
            val phone = asleep("")
            val sleep = phone.sleep()

            fun button(change: Workspace.() -> Workspace): Wakefulness? {
                phone.change(change)
                return sleep.button.value
            }
            assertEquals(null, button { copy(state = ServerValue.Known(WorkspaceState.Stopping)) })
            assertEquals(null, button { copy(state = ServerValue.Known(WorkspaceState.Failed)) })
            assertEquals(null, button { copy(state = ServerValue.Known(WorkspaceState.Deleting)) })
            val stopped = ServerValue.Known(WorkspaceState.Stopped)
            assertEquals(null, button { copy(state = stopped, archivedAt = LATER) })
            assertEquals(Wakefulness.Asleep, button { copy(archivedAt = null) })
            assertEquals(null, button { copy(readOnly = true) })
        }

    @Test
    fun `a failed start keeps the button`() =
        runTest {
            val phone = asleep("")
            val sleep = phone.sleep()

            sleep.start()
            runCurrent()

            assertEquals(Wakefulness.Failed, sleep.button.value)
        }

    @Test
    fun `the reason of the server stands there, asleep and failed, with and without the rules`() =
        runTest {
            for (until in listOf(null, "")) {
                val phone = asleep(until)
                phone.routes["recover"] = { phone.startingReply() }
                val sleep = phone.sleep()
                assertEquals(null, sleep.failure.value)

                for (state in listOf(WorkspaceState.Stopped, WorkspaceState.Failed)) {
                    phone.change { copy(state = ServerValue.Known(state), errorCode = "mcp_limit", recoverable = true) }
                    assertEquals(DetailsFailure("mcp_limit", isRecoverable = true), sleep.failure.value, "$state")
                    assertEquals(Wakefulness.Failed.takeIf { until != null }, sleep.button.value, "$state")
                }
                sleep.start()
                runCurrent()
                assertEquals(null, sleep.failure.value, "not while it starts")
            }
        }

    @Test
    fun `whoever can't start it again reads why, without a button`() =
        runTest {
            val phone = asleep("")
            val sleep = phone.sleep()

            phone.change { copy(state = ServerValue.Known(WorkspaceState.Failed), errorCode = "sandbox_missing") }
            assertEquals(DetailsFailure("sandbox_missing", isRecoverable = false), sleep.failure.value)
            assertEquals(Wakefulness.Closed, sleep.button.value)

            phone.change { copy(archivedAt = LATER) }
            assertEquals(null to null, sleep.failure.value to sleep.button.value)
            phone.change { copy(archivedAt = null, readOnly = true) }
            assertEquals(null to null, sleep.failure.value to sleep.button.value)
        }

    @Test
    fun `trouble with the connection while it ran is no failed start`() =
        runTest {
            val phone = asleep("")
            val sleep = phone.sleep()

            phone.change { copy(errorCode = "live_connection_unavailable") }

            assertEquals(null to Wakefulness.Asleep, sleep.failure.value to sleep.button.value)
        }

    @Test
    fun `using the field still wakes it until the time, also with an older reason`() =
        runTest {
            val phone = asleep(TEN)
            phone.routes["start"] = { phone.startingReply() }
            phone.change { copy(errorCode = "worker_boot_timeout") }
            val sleep = phone.sleep()
            assertEquals(Wakefulness.Failed, sleep.button.value)

            sleep.use()
            runCurrent()

            assertEquals(listOf("start"), phone.posted.map { it.first })
        }

    @Test
    fun `after eleven minutes only the first insertion wakes the draft until an hour or a send`() =
        runTest {
            val phone = asleep(TEN)
            phone.skip(11.minutes)
            phone.routes["start"] = { phone.startingReply() }
            val sleep = phone.sleep()
            sleep.use()
            runCurrent()
            assertEquals(emptyList(), phone.posted)
            val stamp = sleep.draftInserted(null)
            assertEquals(phone.clock.millis(), stamp)
            repeat(9) { assertEquals(null, sleep.draftInserted(stamp)) }
            runCurrent()
            assertEquals(1, phone.posted.size)

            phone.skip(59.minutes)
            val reopened = phone.sleep()
            assertEquals(null, reopened.draftInserted(stamp))
            phone.skip(2.minutes)
            assertEquals(phone.clock.millis(), reopened.draftInserted(stamp))
            runCurrent()
            assertEquals(2, phone.posted.size)
            assertEquals(phone.clock.millis(), phone.sleep().draftInserted(null))
            runCurrent()
            assertEquals(3, phone.posted.size)
        }

    @Test
    fun `no typing wake without rules, for a reader, or after a refused start`() =
        runTest {
            assertEquals(null, asleep(null).sleep().draftInserted(null))
            val phone = asleep("")
            phone.change { copy(readOnly = true) }
            assertEquals(null, phone.sleep().draftInserted(null))
            phone.change { copy(readOnly = false, errorCode = "worker_boot_timeout") }
            assertEquals(null, phone.sleep().draftInserted(null))
            phone.change { copy(errorCode = null, state = ServerValue.Known(WorkspaceState.Failed)) }
            assertEquals(null, phone.sleep().draftInserted(null))
            runCurrent()
            assertEquals(emptyList(), phone.posted)
        }

    @Test
    fun `typing still uses the connection when only the link knows it is asleep`() =
        runTest {
            val phone = asleep(TEN)
            phone.change { copy(state = ServerValue.Known(WorkspaceState.Running)) }
            phone.routes["start"] = { phone.startingReply() }
            assertEquals(null, phone.sleep().draftInserted(null))
            runCurrent()
            assertEquals(1, phone.posted.size)
        }

    private fun TestScope.asleep(until: String?) =
        ChangesPhone(this).apply {
            link.value = LinkState.Asleep
            change { copy(state = ServerValue.Known(WorkspaceState.Stopped), wakesOnUseUntil = until) }
            skipped = -testScheduler.currentTime
        }

    private fun ChangesPhone.skip(time: Duration) {
        skipped += time.inWholeMilliseconds
    }

    private fun ChangesPhone.startingReply(): String {
        val changed = workspace.value.copy(state = ServerValue.Known(WorkspaceState.Starting), updatedAt = LATER)
        return WireJson.encodeToString(WorkspaceResponse(changed))
    }

    private companion object {
        const val TEN = "2036-01-01T00:10:00.000Z"
        const val LATER = "2036-01-01T00:20:00.000Z"
    }
}
