package build.zeros.core.send

import build.zeros.core.CloudFailure
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** A message of the session, said in other words: the session goes on from there. */
class ReplaceTest {
    private fun phone(test: suspend (SendPhone) -> Unit) = runTest { test(SendPhone(this)) }

    /** The agent answered `one` and then `two`. */
    private fun answered(test: suspend (SendPhone) -> Unit) =
        phone { phone ->
            for (text in listOf("one", "two")) {
                phone.type(text)
                phone.begin(text)
                phone.end(text)
            }
            phone.wait(1.minutes)
            phone.server.asked.clear()
            test(phone)
        }

    private val SendPhone.work: List<String> get() = server.asked.filterNot { it.startsWith("read") }

    @Test
    fun `the message and all after it leave the session before the new words go`() =
        answered { phone ->
            phone.sayAgain("one", to = "uno")
            assertEquals(listOf("take out one", "post uno"), phone.work)
            assertEquals(emptySet(), phone.chat)
            assertEquals(
                "m1",
                phone.state.outgoing
                    .single()
                    .replaces,
            )
            phone.begin("uno")
            phone.end("uno")
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.card)
            assertEquals(1, phone.server.items.count { it.text == "uno" })
        }

    @Test
    fun `it ends what the agent does, and what waits goes on after it`() =
        phone { phone ->
            phone.type("one")
            phone.begin("one")
            phone.type("later")
            phone.sayAgain("one", to = "uno")
            assertTrue("take out one" in phone.work)
            // The live connection still tells of the turn that ends.
            phone.live(LiveState.Stopping)
            assertFalse(phone.state.isPaused)
            assertFalse("post uno" in phone.work)
            phone.live(LiveState.Idle)
            assertTrue("post uno" in phone.work)
            assertEquals(listOf("later: Agent"), phone.card)
            phone.begin("uno")
            phone.end("uno")
            phone.wait(1.minutes)
            assertEquals(listOf("one", "uno", "later"), phone.server.texts)
        }

    @Test
    fun `one that an agent may have begun with waits for the person`() =
        phone { phone ->
            phone.type("one")
            phone.begin("one")
            phone.end("one")
            phone.wait(1.minutes)
            phone.type("two")
            // Its answer is here, and the session doesn't show it yet.
            phone.sayAgain("one", to = "uno")
            phone.wait(10.seconds)
            assertEquals(listOf("two: NotDelivered"), phone.card)
            phone.begin("uno")
            phone.end("uno")
            phone.wait(5.minutes)
            assertEquals(listOf("one", "two", "uno"), phone.server.texts)
            val id =
                phone.state.rows
                    .single()
                    .message.id
            phone.tap { retry(id) }
            assertEquals(listOf("one", "two", "uno", "two"), phone.server.texts)
        }

    @Test
    fun `one that an agent had begun with doesn't come back`() =
        phone { phone ->
            phone.type("one")
            phone.begin("one")
            phone.end("one")
            phone.wait(1.minutes)
            phone.type("two")
            // Only the session itself knows it so far.
            phone.server.begin("two")
            phone.chat += phone.server["two"].id
            phone.sayAgain("one", to = "uno")
            phone.begin("uno")
            phone.end("uno")
            phone.wait(5.minutes)
            assertEquals(emptyList(), phone.card)
            assertEquals(listOf("one", "two", "uno"), phone.server.texts)
        }

    @Test
    fun `while the workspace sleeps nothing leaves the session`() =
        answered { phone ->
            phone.become(WorkspaceState.Stopped)
            phone.server.onWake = { phone.server.workspaceState = WorkspaceState.Starting }
            phone.sayAgain("two", to = "dos")
            assertEquals(listOf("start"), phone.work)
            assertEquals(listOf("dos: Workspace"), phone.card)
            assertEquals(2, phone.chat.size)
            phone.become(WorkspaceState.Running)
            phone.wait(10.seconds)
            assertEquals(listOf("start", "take out two", "post dos"), phone.work)
            assertEquals(1, phone.chat.size)
        }

    @Test
    fun `without an answer it is taken out again, and the words go once`() =
        answered { phone ->
            val takeOut = phone.takeOut
            var tries = 0
            phone.takeOut = {
                takeOut(it)
                if (++tries < 3) throw CloudFailure(CloudFailure.Reason.Unreachable)
            }
            phone.sayAgain("one", to = "uno")
            assertEquals(listOf("uno: Connection"), phone.card)
            assertEquals(listOf("take out one"), phone.work)
            phone.wait(1.minutes)
            assertEquals(List(3) { "take out one" } + "post uno", phone.work)
        }

    @Test
    fun `refused, the words stay on the phone and can go again`() =
        answered { phone ->
            val takeOut = phone.takeOut
            phone.takeOut = { throw CloudFailure(CloudFailure.Reason.Refused) }
            val id = phone.sayAgain("one", to = "uno")
            assertEquals(listOf("uno: Refused"), phone.card)
            assertEquals(2, phone.chat.size)
            phone.wait(5.minutes)
            assertEquals(emptyList(), phone.work)
            phone.takeOut = takeOut
            phone.tap { retry(id) }
            assertEquals(listOf("take out one", "post uno"), phone.work)
        }

    @Test
    fun `refused after the cut, the words stay on the phone, and the cut isn't made again`() =
        answered { phone ->
            val takeOut = phone.takeOut
            phone.takeOut = {
                takeOut(it)
                phone.server.faults +=
                    FakePrompts.Fault.Answer(400, body = """{"error":{"code":"invalid_request","message":""}}""")
            }
            val id = phone.sayAgain("one", to = "uno")
            assertEquals(listOf("take out one", "refused"), phone.work)
            assertEquals(emptySet(), phone.chat)
            assertEquals(listOf("uno: Refused"), phone.card)

            phone.close()
            phone.start()
            phone.wait(5.minutes)
            assertEquals(listOf("uno: Refused"), phone.card)
            phone.tap { retry(id) }
            assertEquals(listOf("take out one", "refused", "post uno"), phone.work)
        }

    @Test
    fun `it goes on after the app was closed`() =
        answered { phone ->
            val takeOut = phone.takeOut
            phone.takeOut = { CompletableDeferred<Unit>().await() }
            phone.sayAgain("one", to = "uno")
            phone.close()
            phone.takeOut = takeOut
            phone.start()
            // What was on its way then could still stop what goes now.
            phone.wait(2.seconds)
            assertEquals(emptyList(), phone.work)
            phone.wait(2.seconds)
            assertEquals(listOf("take out one", "post uno"), phone.work)
        }

    @Test
    fun `deleted while it waits, it takes nothing out`() =
        answered { phone ->
            phone.isOnline.value = false
            val id = phone.sayAgain("one", to = "uno")
            assertEquals(listOf("uno: Connection"), phone.card)
            assertEquals(true, phone.tap { delete(id) })
            phone.isOnline.value = true
            phone.wait(1.minutes)
            assertEquals(emptyList(), phone.work)
            assertEquals(2, phone.chat.size)
        }
}
