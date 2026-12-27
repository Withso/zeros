package build.zeros.core.rooms

import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.Chat
import build.zeros.core.chat.FakeHistory
import build.zeros.core.chat.FakeSavedChats
import build.zeros.core.chat.KeptChats
import build.zeros.core.chat.Message
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Runnable
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.coroutines.CoroutineContext
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class MessagesWrittenTest {
    private fun written(
        payload: String,
        kind: String = "text",
    ) = Message(3, "id", kind, payload, 1_000).written.takeIf { kind == "text" }

    @Test
    fun `only what a person wrote here counts`() {
        val message = assertNotNull(written("""{"role":"user","text":"how does it\n\n work?  "}"""))
        assertEquals(WrittenMessage("id", 3, "how does it work?", 0, 0, Instant.ofEpochSecond(1)), message)

        assertNull(written("""{"role":"assistant","text":"like this"}"""))
        assertNull(written("""{"role":"user","text":"Done","localNote":{"event":"done"}}"""))
        assertNull(written("""{"role":"user","text":"please look","localFrom":{"chatId":"other"}}"""))
        assertNull(written("""{"role":"user","text":"Chat finished","autoAction":"handover-result"}"""))
        assertNull(written("""{"role":"user","text":"  "}"""))
        assertNull(written("""{"role":"user"}"""))
        assertNull(written("not json"))
        assertNull(written("""{"role":"user","text":{"a new":"form"}}"""))
    }

    @Test
    fun `what stands in the session is shown, not what the agent read`() {
        val sent = """{"role":"user","text":"a long brief","displayText":"Create PR","autoAction":"create-pr"}"""

        assertEquals("Create PR", written(sent)?.text)
    }

    @Test
    fun `a message can carry only photos and files`() {
        val attachments = """[{"kind":"image","name":"a"},{"kind":"image"},{"kind":"text"},{"kind":"something new"}]"""
        val message = assertNotNull(written("""{"role":"user","text":"","attachments":$attachments}"""))

        assertEquals("", message.text)
        assertEquals(2, message.photos)
        assertEquals(2, message.files)
    }

    @Test
    fun `older ones come page by page`() =
        runTest {
            val history = FakeHistory()
            history.add(1_000)
            for (index in listOf(0, 10, 999)) history.edit(index, """{"role":"user","text":"question $index"}""")
            val kept = KeptChats(AccountKey("alpha", "me"), FakeSavedChats(), backgroundScope)
            val clock = Clock.fixed(Instant.EPOCH, ZoneOffset.UTC)
            val chat = Chat(FakeHistory.CHAT, history.client, kept, backgroundScope, clock)
            val written =
                chat
                    .written(
                        StandardTestDispatcher(testScheduler),
                    ).stateIn(backgroundScope, SharingStarted.Eagerly, null)
            runCurrent()
            assertNull(written.value?.messages)

            chat.refresh()
            runCurrent()
            assertEquals(listOf(999), written.value?.messages?.map { it.index })
            assertEquals(false, written.value?.isComplete)

            repeat(3) { chat.loadOlder() }
            runCurrent()
            assertEquals(listOf(0, 10, 999), written.value?.messages?.map { it.index })
            assertEquals(true, written.value?.isComplete)

            history.edit(10, """{"role":"user","text":"changed"}""")
            chat.refresh()
            history.isOnline = false
            chat.refresh()
            runCurrent()
            assertEquals(
                "changed",
                written.value
                    ?.messages
                    ?.get(1)
                    ?.text,
            )
            assertTrue(written.value?.failure != null)
        }

    @Test
    fun `the thread that shows them doesn't read them`() =
        runTest {
            val history = FakeHistory()
            history.add(1)
            history.edit(0, """{"role":"user","text":"question"}""")
            val kept = KeptChats(AccountKey("alpha", "me"), FakeSavedChats(), backgroundScope)
            val chat = Chat(FakeHistory.CHAT, history.client, kept, backgroundScope, Clock.systemUTC())
            chat.refresh()
            val work = ArrayDeque<Runnable>()
            val reader =
                object : CoroutineDispatcher() {
                    override fun dispatch(
                        context: CoroutineContext,
                        block: Runnable,
                    ) {
                        work += block
                    }
                }
            val written = chat.written(reader).stateIn(backgroundScope, SharingStarted.Eagerly, null)
            runCurrent()
            assertNull(written.value)
            while (work.isNotEmpty()) work.removeFirst().run()
            runCurrent()
            assertEquals(listOf("question"), written.value?.messages?.map { it.text })
        }
}
