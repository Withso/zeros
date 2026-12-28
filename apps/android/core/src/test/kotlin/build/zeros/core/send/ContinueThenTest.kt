package build.zeros.core.send

import build.zeros.core.send.SendPhone.Companion.OPTIONS
import build.zeros.core.trouble.Trouble
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

class ContinueThenTest {
    private val limit =
        Trouble.UsageLimit(
            "failed",
            Instant.ofEpochMilli(SendPhone.START + 60_000),
            listOf(Trouble.Action.Continue),
        )

    private fun planned(test: (SendPhone) -> Unit) =
        runTest {
            val phone = SendPhone(this)
            phone.server.stopCount = "1.2.0"
            phone.foreground.value = Any()
            phone.currentLimit = { limit }
            phone.stillOpen = { true }
            phone.start()
            phone.tap { readWake() }
            assertEquals(true, phone.tap { plan(limit, MessageContent("Continue"), OPTIONS) })
            assertTrue(phone.card.isEmpty())
            assertEquals("failed", phone.state.planned?.continueTurn)
            test(phone)
        }

    @Test
    fun onlyWhileOpenIncludingAfterAWorkerRestoredTheAccount() =
        planned { phone ->
            phone.foreground.value = null
            phone.start()
            phone.wait(5.minutes)
            assertTrue(phone.server.texts.isEmpty())
            phone.foreground.value = Any()
            phone.wait(2.seconds)
            phone.start()
            phone.wait(5.minutes)
            assertEquals(listOf("Continue"), phone.server.texts)
            assertEquals(listOf("1.2.0"), phone.server.guarded)
        }

    @Test
    fun theClockMovesBothWays() =
        planned { phone ->
            phone.shift = -60_000
            phone.foreground.value = Any()
            phone.wait(70.seconds)
            assertTrue(phone.server.texts.isEmpty())
            phone.shift = 60_000
            phone.foreground.value = Any()
            phone.wait(1.seconds)
            assertEquals(listOf("Continue"), phone.server.texts)
        }

    @Test
    fun aStopEvenIfItIsAlreadyRunningAgain() =
        planned { phone ->
            phone.server.stopCount = "1.3.4"
            phone.wait(2.minutes)
            assertTrue(phone.server.texts.isEmpty())
            assertNull(phone.state.planned?.continueTurn)
        }

    @Test
    fun aNewerTurnDisarmsTheTimer() =
        planned { phone ->
            phone.currentLimit = { limit.copy(turnId = "other") }
            phone.wait(2.minutes)
            assertTrue(phone.server.texts.isEmpty())
            assertNull(phone.state.planned?.continueTurn)
        }

    @Test
    fun aCloseElsewhereDuringTheWait() =
        planned { phone ->
            phone.stillOpen = { false }
            phone.start()
            phone.wait(2.minutes)
            assertNull(phone.state.planned?.continueTurn)
            assertTrue(phone.server.texts.isEmpty())
        }

    @Test
    fun aNewSendDuringTheLastReadWins() =
        planned { phone ->
            val held = CompletableDeferred<Unit>()
            phone.currentLimit = {
                held.await()
                limit
            }
            phone.wait(61.seconds)
            phone.type("instead")
            held.complete(Unit)
            phone.wait(1.minutes)
            assertEquals(listOf("instead"), phone.server.texts)
        }

    @Test
    fun leavingDuringTheFinalReadWaitsUntilTheNextOpening() =
        planned { phone ->
            val held = CompletableDeferred<Unit>()
            phone.currentLimit = {
                held.await()
                limit
            }
            phone.wait(61.seconds)
            phone.foreground.value = null
            held.complete(Unit)
            phone.wait(1.minutes)
            assertTrue(phone.server.texts.isEmpty())
            phone.foreground.value = Any()
            phone.wait(1.minutes)
            assertEquals(listOf("Continue"), phone.server.texts)
        }

    @Test
    fun writingWhileTheAdmissionIsBeingSavedWins() =
        planned { phone ->
            phone.saved.time = { 2.seconds }
            phone.wait(61.seconds)
            phone.sender.cancelPlan()
            phone.wait(1.minutes)
            phone.start()
            phone.wait(1.minutes)
            assertTrue(phone.server.texts.isEmpty())
            assertNull(phone.state.planned?.continueTurn)
        }

    @Test
    fun aPlanCanStillBeCancelledOfflineAfterRestart() =
        planned { phone ->
            phone.isOnline.value = false
            phone.start()
            assertTrue(phone.state.canPlan)
            phone.sender.cancelPlan()
            phone.wait(2.minutes)
            phone.isOnline.value = true
            phone.start()
            phone.wait(1.minutes)
            assertTrue(phone.server.texts.isEmpty())
            assertNull(phone.state.planned?.continueTurn)
        }

    @Test
    fun theLatestPermissionCounts() =
        planned { phone ->
            phone.server.workspace += "readOnly" to JsonPrimitive(true)
            phone.wait(2.minutes)
            assertTrue(phone.server.texts.isEmpty())
            assertNull(phone.state.planned?.continueTurn)
        }

    @Test
    fun neitherThePlanNorItsAdmissionRequiresAWorker() {
        val message =
            QueuedMessage("later", MessageContent("Continue"), OPTIONS, 1, notBefore = 2, continueTurn = "failed")
        val queue = SendQueue(messages = listOf(message))
        assertFalse(queue.changeFrom(SendQueue()).schedule)
        assertFalse(queue.sending(message.id, "body").changeFrom(queue).schedule)
        assertNull(queue.held().planned)
        assertNull(queue.next(false))
    }
}
