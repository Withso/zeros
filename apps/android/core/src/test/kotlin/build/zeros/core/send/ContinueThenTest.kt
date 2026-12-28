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
    fun anAcceptedSuccessorWinsWhileHistoryLags() =
        planned { phone ->
            phone.server.others("Mac")
            phone.server.end("Mac")
            phone.wait(2.minutes)
            assertNull(phone.state.planned)
            assertEquals(listOf("Mac"), phone.server.texts)
        }

    @Test
    fun cancellingOnAFullPhoneKeepsThePlanVisibleUntilSaved() =
        planned { phone ->
            phone.saved.isFull = true
            phone.sender.cancelPlan()
            phone.wait(1.seconds)
            assertTrue(phone.state.isPhoneFull)
            assertEquals("failed", phone.state.planned?.continueTurn)
            phone.saved.isFull = false
            phone.sender.cancelPlan()
            phone.wait(1.seconds)
            assertNull(phone.state.planned)
            phone.start()
            phone.wait(2.minutes)
            assertTrue(phone.server.texts.isEmpty())
        }

    @Test
    fun bothPhonesUseTheSameCaseSensitiveNames() {
        assertEquals("97c68fed-7ba4-5720-97ad-6d45adb92486", continuationId("chat-1", "message-1"))
        assertEquals(
            "04eb687b-2ecd-58db-9b20-118fe7c13d8d",
            continuationId("0b0f7a52-6f0e-4c1c-8a50-0f3f5b8d9a11", "B3E6D7C2-1111-4222-8333-444455556666"),
        )
    }

    @Test
    fun bothPhonesGetTheSameReceiptForTheSameRequest() =
        planned { phone ->
            val before = phone.saved.saved.toMap()
            phone.wait(61.seconds)
            assertEquals(listOf("Continue"), phone.server.texts)
            phone.close()
            phone.saved.saved.putAll(before)
            phone.start()
            phone.wait(3.seconds)
            assertEquals(2, phone.server.asked.count { it == "post Continue" })
            assertEquals(listOf("Continue"), phone.server.texts)
            assertEquals(1, phone.server.guarded.size)
            assertNull(phone.state.planned)
        }

    @Test
    fun aWaitingTimerUpgradesItsIdButARequestThatMayHaveArrivedKeepsItsOwn() {
        val old =
            QueuedMessage("old", MessageContent("Continue"), OPTIONS, 1, notBefore = 2, continueTurn = "message-1")
        val queue = SendQueue(messages = listOf(old))
        val waiting = queue.restored(chatId = "chat-1")
        assertEquals("97c68fed-7ba4-5720-97ad-6d45adb92486", waiting.planned?.id)
        assertEquals(setOf("old"), waiting.changeFrom(queue).gone)
        val sending = queue.sending("old", "exact request").restored(chatId = "chat-1")
        assertEquals("old", sending.unsure?.id)
        assertFalse(sending.needsDelivery)
        val earlier = SendQueue(messages = listOf(old.copy(continueTurn = null)))
        assertTrue(earlier.sending("old", "exact request").restored().needsDelivery)
    }

    @Test
    fun aPersonChangingTheAutomaticMessageKeepsConflictHandling() {
        val message = QueuedMessage("compact", MessageContent("Continue"), OPTIONS, 1, continueTurn = "message-1")
        val queue = SendQueue(messages = listOf(message))
        assertTrue(queue.needsDelivery)
        assertTrue(queue.sending(message.id, "request").needsDelivery)
        val edited = queue.edited(message.id, MessageContent("My new words"), OPTIONS)
        assertNull(edited.messages.single().continueTurn)
    }

    @Test
    fun anotherPhoneContinuedTheSameTurnWithDifferentWords() =
        planned { phone ->
            val id = "eb56a4eb-cb29-5ef3-8bcf-add6f021c868"
            phone.server.take(
                """{"chatId":"chat","userMessageId":"$id","prompt":[{"type":"text","text":"From another phone"}]}""",
            )
            phone.wait(2.minutes)
            assertEquals(listOf("From another phone"), phone.server.texts)
            assertEquals(1, phone.server.asked.count { it == "prompt_conflict" })
            assertNull(phone.state.planned)
            assertTrue(phone.card.isEmpty())
            assertTrue(phone.bubbles.isEmpty())
            phone.start()
            phone.wait(2.minutes)
            assertEquals(1, phone.server.asked.count { it == "prompt_conflict" })
            assertTrue(phone.card.isEmpty())
        }

    @Test
    fun cancellingAndPlanningAgainKeepsTheSameIdAndCanSend() =
        planned { phone ->
            val first = phone.state.planned?.id
            phone.sender.cancelPlan()
            phone.wait(1.seconds)
            assertNull(phone.state.planned)
            assertTrue(phone.tap { plan(limit, MessageContent("Continue"), OPTIONS) } == true)
            assertEquals(first, phone.state.planned?.id)
            phone.wait(2.minutes)
            assertEquals(
                first,
                phone.server.items
                    .single()
                    .id,
            )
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
