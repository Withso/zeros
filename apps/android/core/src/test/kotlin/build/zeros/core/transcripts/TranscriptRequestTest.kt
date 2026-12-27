package build.zeros.core.transcripts

import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.Chat
import build.zeros.core.chat.FakeHistory
import build.zeros.core.chat.FakeSavedChats
import build.zeros.core.chat.KeptChats
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class TranscriptRequestTest {
    private val history = FakeHistory()
    private val clock = Clock.fixed(Instant.EPOCH, ZoneOffset.UTC)

    private fun TestScope.request() =
        TranscriptRequest(
            Transcripts(history.client, clock, StandardTestDispatcher(testScheduler)),
            backgroundScope,
        )

    private fun TestScope.chat(): Chat {
        history.add(3)
        history.edit(0, """{"id":"message-0","kind":"text","createdAt":1,"role":"user","text":"How?"}""")
        history.edit(1, """{"id":"message-1","kind":"text","createdAt":1,"role":"agent","text":"First I look."}""")
        history.edit(2, """{"id":"message-2","kind":"text","createdAt":1,"role":"agent","text":"Like this."}""")
        val kept = KeptChats(AccountKey("alpha", "me"), FakeSavedChats(), backgroundScope)
        return Chat(FakeHistory.CHAT, history.client, kept, backgroundScope, clock)
    }

    @Test
    fun `what was read waits for a screen`() =
        runTest {
            val request = request()
            request.ask(chat(), "Loader", TranscriptUse.Share)
            assertNull(request.read.value)
            runCurrent()

            val read = assertNotNull(request.read.value)
            assertEquals(TranscriptUse.Share, read.use)
            assertEquals("Loader", read.title)
            assertTrue("# Loader" in read.text?.text.orEmpty())
            request.forget()
            runCurrent()
            assertNull(request.read.value)
        }

    @Test
    fun `only the last wish counts`() =
        runTest {
            val request = request()
            val chat = chat()
            request.ask(chat, "Loader", TranscriptUse.CopyConcise)
            request.ask(chat, "Loader", TranscriptUse.CopyFull)
            runCurrent()

            val read = assertNotNull(request.read.value)
            assertEquals(TranscriptUse.CopyFull, read.use)
            assertTrue("First I look." in read.text?.text.orEmpty())
        }

    @Test
    fun `nothing comes any more once nobody waits for it`() =
        runTest {
            val request = request()
            request.ask(chat(), "Loader", TranscriptUse.CopyFull)
            request.forget()
            runCurrent()

            assertNull(request.read.value)
        }

    @Test
    fun `a session that can't be read says so`() =
        runTest {
            val request = request()
            history.isOnline = false
            request.ask(chat(), null, TranscriptUse.CopyFull)
            runCurrent()

            val read = assertNotNull(request.read.value)
            assertNull(read.text)
        }
}
