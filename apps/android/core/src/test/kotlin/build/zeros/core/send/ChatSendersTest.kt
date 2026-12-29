package build.zeros.core.send

import build.zeros.core.Placement
import build.zeros.core.ServerValue
import build.zeros.core.WorkspaceState
import build.zeros.core.chat.FakeHistory
import build.zeros.core.home.HomePhone
import build.zeros.core.live.LiveNotice
import build.zeros.core.live.LiveState
import build.zeros.core.send.SendPhone.Companion.OPTIONS
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** All sessions of an organization in which something waits, over the life of the app. */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatSendersTest {
    private fun home(test: suspend TestScope.(HomePhone) -> Unit) =
        runTest {
            val phone = HomePhone(this)
            phone.workspaces += WORKSPACE
            phone.start()
            try {
                test(phone)
            } finally {
                // Nothing is asked for ever.
                phone.hasNetwork.value = false
            }
        }

    private fun TestScope.wait(time: Duration) {
        advanceTimeBy(time)
        runCurrent()
    }

    private val HomePhone.sender: ChatSender get() = home.senders.open(ID, "chat")

    private fun TestScope.type(
        phone: HomePhone,
        text: String,
        id: String = text,
    ): SendResult? {
        val result = backgroundScope.async { phone.sender.send(MessageContent(text), OPTIONS, id = id) }
        runCurrent()
        return if (result.isCompleted) result.getCompleted() else null
    }

    private fun TestScope.tap(
        phone: HomePhone,
        action: suspend ChatSender.() -> Unit,
    ) {
        backgroundScope.async { phone.sender.action() }
        runCurrent()
    }

    private fun TestScope.hear(
        phone: HomePhone,
        state: LiveState?,
    ) {
        phone.home.heard(mapOf(ID to listOfNotNull(state).associateBy { "chat" }))
        runCurrent()
    }

    private fun ChatSender.texts() = state.value.rows.map { it.message.content.text }

    /** Both wait, because there is no network. */
    private fun waiting(test: suspend TestScope.(HomePhone) -> Unit) =
        home { phone ->
            phone.hasNetwork.value = false
            assertEquals(SendResult.Saved("one"), type(phone, "one"))
            assertEquals(SendResult.Saved("two"), type(phone, "two"))
            test(phone)
        }

    /** Something else has written what is saved. */
    private fun HomePhone.rewrite(change: (FakeSavedSends.Saved) -> FakeSavedSends.Saved) {
        savedSends.saved.keys
            .toList()
            .forEach { savedSends.saved[it] = change(savedSends.saved.getValue(it)) }
    }

    @Test
    fun `a session has one sender, however its workspace is written`() =
        home { phone ->
            assertSame(phone.sender, phone.home.senders.open(ID.uppercase(), "chat"))
            assertNotSame(phone.sender, phone.home.senders.open(ID, "other"))
        }

    @Test
    fun `what waits goes on after a restart without anyone opening the session`() =
        waiting { phone ->
            phone.hasNetwork.value = true
            phone.start()
            wait(10.seconds)
            assertEquals(listOf("one"), phone.prompts.texts)
            phone.prompts.begin("one")
            hear(phone, LiveState.Working)
            phone.prompts.end("one")
            hear(phone, null)
            wait(1.minutes)
            assertEquals(listOf("one", "two"), phone.prompts.texts)
            phone.prompts.end("two")
            wait(2.minutes)
            assertEquals(
                emptyMap(),
                phone.savedSends.saved.values
                    .single()
                    .messages,
            )
        }

    @Test
    fun `says where something waits only once it has read that`() =
        waiting { phone ->
            phone.savedSends.isUnreadable = true
            phone.start()
            val senders = phone.home.senders
            val restored = backgroundScope.async { senders.restored() }
            wait(30.seconds)
            assertFalse(restored.isCompleted)
            phone.savedSends.isUnreadable = false
            restored.await()
            assertEquals(setOf("chat"), senders.unsent.value.mapTo(mutableSetOf()) { it.chatId })
        }

    @Test
    fun `a disk that can't be read at the start is read later`() =
        waiting { phone ->
            phone.hasNetwork.value = true
            phone.savedSends.isUnreadable = true
            phone.start()
            wait(30.seconds)
            assertFalse(phone.sender.state.value.isReady)
            assertEquals(emptyList(), phone.prompts.asked)
            phone.savedSends.isUnreadable = false
            wait(1.minutes)
            assertEquals(listOf("one"), phone.prompts.texts)
        }

    @Test
    fun `nothing goes to a workspace that isn't in the cloud`() =
        waiting { phone ->
            val (chat, saved) =
                phone.savedSends.saved.entries
                    .single()
            val other =
                chat.copy(
                    workspace =
                        chat.workspace.copy(
                            placement =
                                Placement.entries.first {
                                    it !=
                                        Placement.Cloud
                                },
                        ),
                )
            phone.savedSends.saved.clear()
            phone.savedSends.saved[other] = saved
            phone.hasNetwork.value = true
            phone.start()
            wait(10.minutes)
            assertEquals(emptyList(), phone.prompts.asked)
            assertEquals(setOf(other), phone.savedSends.saved.keys)
        }

    // The workspace goes away

    @Test
    fun `removing a workspace ends its senders and erases what they saved`() =
        waiting { phone ->
            val before = phone.sender
            phone.home.notice(LiveNotice.WorkspaceRemoved(ID.uppercase()))
            runCurrent()
            assertEquals(emptyMap(), phone.savedSends.saved)
            assertEquals(emptyList(), before.texts())
            assertEquals(SendResult.NotSaved, before.send(MessageContent("three"), OPTIONS))
            phone.hasNetwork.value = true
            wait(10.minutes)
            assertNotSame(before, phone.sender)
            assertEquals(emptyList(), phone.sender.texts())
            phone.start()
            wait(10.minutes)
            assertEquals(emptyList(), phone.prompts.asked)
            assertEquals(emptyMap(), phone.savedSends.saved)
        }

    @Test
    fun `nothing is left of a workspace that is removed while something is being saved or read`() {
        for (time in listOf(0, 50, 150, 250)) {
            waiting { phone ->
                phone.savedSends.time = { 100.milliseconds }
                assertNull(type(phone, "three"))
                wait(time.milliseconds)
                phone.home.notice(LiveNotice.WorkspaceRemoved(ID))
                // Opened again before the rest is done.
                phone.sender
                wait(5.seconds)
                assertEquals(emptyMap(), phone.savedSends.saved, "$time")
                assertEquals(emptyList(), phone.sender.texts(), "$time")
                phone.hasNetwork.value = true
                wait(1.minutes)
                assertEquals(emptyList(), phone.prompts.texts, "$time")
            }
        }
    }

    @Test
    fun `an archived workspace keeps what waits, and nothing brings it back`() =
        waiting { phone ->
            // A restart knows it from no list at first.
            for (isRestarted in listOf(false, true)) {
                phone.workspaces[0] = WORKSPACE.copy(archivedAt = "2026-01-02T00:00:00.000Z")
                phone.home.notice(LiveNotice.WorkspaceChanged(HomePhone.ORGANIZATION, ID))
                wait(1.minutes)
                phone.hasNetwork.value = true
                if (isRestarted) phone.start()
                val asked = phone.asked.size
                wait(60.minutes)
                assertEquals(emptyList(), phone.prompts.asked, "$isRestarted")
                assertEquals(listOf("one", "two"), phone.sender.texts(), "$isRestarted")
                assertEquals(
                    setOf(WaitReason.Problem(SendProblem.Archived, null)),
                    phone.sender.state.value.rows
                        .map { it.reason }
                        .toSet(),
                )
                assertTrue(phone.asked.size - asked < 5, "${phone.asked}")
            }
            phone.workspaces[0] = WORKSPACE
            phone.home.notice(LiveNotice.WorkspaceChanged(HomePhone.ORGANIZATION, ID))
            wait(1.minutes)
            assertEquals(emptyList(), phone.prompts.asked)
            tap(phone) { resume() }
            wait(1.minutes)
            assertEquals(listOf("one"), phone.prompts.texts)
        }

    // Saved by another version

    @Test
    fun `without a readable head the messages wait for the person`() {
        for (head in listOf("", "{", "[]", """{"order":7}""", """{"order":["two"]}""")) {
            waiting { phone ->
                phone.rewrite { FakeSavedSends.Saved(head, it.messages) }
                phone.hasNetwork.value = true
                phone.start()
                wait(10.minutes)
                assertEquals(emptyList(), phone.prompts.texts, head)
                assertEquals(setOf("one", "two"), phone.sender.texts().toSet(), head)
                assertTrue(phone.sender.state.value.isPaused, head)
                tap(phone) { resume() }
                wait(10.seconds)
                assertEquals(1, phone.prompts.texts.size, head)
            }
        }
    }

    @Test
    fun `a message that can't be read stays saved and is said to be there, and the others go`() {
        val changes =
            mapOf<String, (String) -> String>(
                "nothing" to { "" },
                "cut" to { it.dropLast(10) },
                "another state" to { it.replace("\"id\":\"one\"", "\"id\":\"one\",\"state\":\"Dreaming\"") },
                "another message" to { it.replace("\"id\":\"one\"", "\"id\":\"two\"") },
            )
        for ((name, change) in changes) {
            waiting { phone ->
                val whole =
                    phone.savedSends.saved.values
                        .single()
                        .messages
                        .getValue("one")
                val broken = change(whole)
                assertNotEquals(whole, broken, name)
                phone.rewrite { FakeSavedSends.Saved(it.head, it.messages + ("one" to broken)) }
                phone.hasNetwork.value = true
                repeat(2) {
                    phone.start()
                    wait(1.minutes)
                    assertTrue(phone.sender.state.value.hasUnreadable, name)
                    assertEquals(listOf("two"), phone.prompts.texts, name)
                }
                phone.prompts.end("two")
                wait(5.minutes)
                assertEquals(
                    mapOf("one" to broken),
                    phone.savedSends.saved.values
                        .single()
                        .messages,
                    name,
                )

                // A version that can read it again has it back.
                phone.rewrite { FakeSavedSends.Saved(it.head, mapOf("one" to whole)) }
                phone.start()
                wait(1.minutes)
                assertFalse(phone.sender.state.value.hasUnreadable, name)
                assertEquals(listOf("two", "one"), phone.prompts.texts, name)
            }
        }
    }

    @Test
    fun `a message that is said to have arrived without its receipt is asked for`() {
        for (hasArrived in listOf(true, false)) {
            home { phone ->
                type(phone, "one")
                wait(10.seconds)
                assertEquals(listOf("one"), phone.prompts.texts)
                phone.rewrite { saved ->
                    val receipt = Regex(""","receipt":\{[^}]*\}""")
                    FakeSavedSends.Saved(saved.head, saved.messages.mapValues { it.value.replace(receipt, "") })
                }
                assertFalse(
                    "receipt" in
                        phone.savedSends.saved.values
                            .single()
                            .messages
                            .getValue("one"),
                )
                if (!hasArrived) phone.prompts.items.clear()
                phone.start()
                wait(10.seconds)
                assertEquals(if (hasArrived) 1 else 0, phone.prompts.texts.size)
                val problem = SendProblem.NotReceived.takeUnless { hasArrived }
                val row =
                    phone.sender.state.value.rows
                        .singleOrNull()
                assertEquals(problem, (row?.reason as? WaitReason.Problem)?.problem)
            }
        }
    }

    // What the session shows

    /** The server ended the message before it says that an agent had it. */
    private fun ended(
        id: String,
        sentAfter: Duration,
        test: suspend TestScope.(HomePhone) -> Unit,
    ) = home { phone ->
        phone.history.add(1200)
        phone.now = Instant.ofEpochMilli(1_790_000_000_000 + sentAfter.inWholeMilliseconds)
        assertIs<SendResult.Saved>(type(phone, "hello", id))
        wait(10.seconds)
        assertEquals(listOf("hello"), phone.prompts.texts)
        phone.history.asked.clear()
        phone.prompts.stop()
        hear(phone, LiveState.Stopping)
        hear(phone, null)
        wait(1.minutes)
        test(phone)
    }

    @Test
    fun `a stopped message that stands far up in the session ran, and doesn't wait again`() =
        ended("message-100", sentAfter = 1.seconds) { phone ->
            assertEquals(emptyList(), phone.sender.texts())
            assertEquals(3, phone.history.asked.count { "range" in it && it != "range 0-1" }, "${phone.history.asked}")
        }

    @Test
    fun `a stopped message that isn't in the session waits again`() =
        ended("mine", sentAfter = 1.seconds) { phone ->
            assertEquals(listOf("hello"), phone.sender.texts())
            assertTrue(phone.sender.state.value.isPaused)
        }

    @Test
    fun `only as much of the session is read as was there when the message was written`() =
        ended("mine", sentAfter = 120.minutes) { phone ->
            assertEquals(listOf("hello"), phone.sender.texts())
            assertEquals(1, phone.history.asked.count { "range" in it && it != "range 0-1" }, "${phone.history.asked}")
        }

    private companion object {
        val ID = FakeHistory.CHAT.workspace.workspaceId
        val WORKSPACE =
            HomePhone
                .workspace(
                    "a",
                ).copy(readOnly = false, id = ID, state = ServerValue.Known(WorkspaceState.Running))
    }
}
