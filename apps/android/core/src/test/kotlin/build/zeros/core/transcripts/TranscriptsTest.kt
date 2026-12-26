package build.zeros.core.transcripts

import build.zeros.core.CloudFailure
import build.zeros.core.chat.FakeHistory
import build.zeros.core.chat.FakeHistory.Companion.CHAT
import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.Locale
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class TranscriptsTest {
    private val history = FakeHistory()
    private val progress = mutableListOf<TranscriptProgress>()

    @Test
    fun `a long session is read page by page from its end`() =
        runTest {
            fill(1234)
            val full = transcripts().full(CHAT, "Long", onProgress = progress::add)
            assertEquals(listOf("since 0", "range 834-1334", "range 334-834", "range 0-334"), history.asked)
            assertEquals(listOf(400, 900, 1234).map { TranscriptProgress(it, 1234) }, progress)
            assertEquals(1234, full.count)
            assertEquals(1234, full.messageCount)
            assertFalse(full.isPartial)
            assertEquals(textOf(TranscriptKind.Full, 0 until 1234), full.text)
        }

    @Test
    fun `an empty session has nothing to copy`() =
        runTest {
            for (text in listOf(transcripts().full(CHAT, null), transcripts().concise(CHAT, null))) {
                assertEquals(0, text.messageCount)
                assertEquals(0, text.count)
                assertFalse(text.isPartial)
            }
        }

    @Test
    fun `a session that is here completely isn't loaded again`() =
        runTest {
            fill(3)
            val held = Transcript(history.revision, 3, history.messages, null, null)
            history.isOnline = false
            val text = transcripts().concise(CHAT, "Held", held, progress::add)
            assertEquals(emptyList(), history.asked)
            assertEquals(textOf(TranscriptKind.Concise, 0 until 3, "Held"), text.text)
            assertEquals(listOf(TranscriptProgress(3, 3)), progress)
        }

    @Test
    fun `only what is missing is loaded`() =
        runTest {
            fill(700)
            val held = Transcript(history.revision, 700, history.messages.takeLast(300), null, null)
            assertEquals(textOf(TranscriptKind.Full, 0 until 700), transcripts().full(CHAT, "Long", held).text)
            assertEquals(listOf("range 0-400"), history.asked)
        }

    @Test
    fun `what changes while pages are read is in the text`() =
        runTest {
            fill(900)
            val transcripts = transcripts()
            history.afterNext = {
                history.afterNext = {
                    history.edit(899, payload(899, "Changed at the end"))
                    history.edit(3, payload(3, "Changed at the beginning"))
                    history.add()
                    history.edit(900, payload(900, "New"))
                }
            }
            val text = transcripts.full(CHAT, "Long")
            assertEquals(4, history.asked.size)
            assertTrue(history.asked.last().startsWith("since "))
            assertEquals(901, text.count)
            assertEquals(1, Regex("Changed at the beginning").findAll(text.text).count())
            assertTrue(text.text.endsWith("## Assistant\n\nChanged at the end\n\n## User\n\nNew\n"))
            assertFalse("Message 899\n" in text.text)
        }

    @Test
    fun `someone goes back in the session, so it is read again`() =
        runTest {
            fill(900)
            history.afterNext = { history.afterNext = { history.cut(700) } }
            val text = transcripts().full(CHAT, "Long")
            assertEquals(textOf(TranscriptKind.Full, 0 until 700), text.text)
            assertEquals(700, text.messageCount)
        }

    @Test
    fun `a held part from before someone went back is read again`() =
        runTest {
            fill(600)
            val held = Transcript(history.revision, 600, history.messages.takeLast(100), null, null)
            history.cut(550)
            assertEquals(textOf(TranscriptKind.Full, 0 until 550), transcripts().full(CHAT, "Long", held).text)
        }

    @Test
    fun `a session that never stops changing can't be copied`() =
        runTest {
            fill(1800)

            fun cutAgain() {
                history.cut(history.messages.size - 1)
                history.afterNext = ::cutAgain
            }
            history.afterNext = ::cutAgain
            val failure = assertFailsWith<CloudFailure> { transcripts().full(CHAT, "Long") }
            assertEquals(CloudFailure.Reason.Unreachable, failure.reason)
        }

    @Test
    fun `no connection and a refusal are told apart`() =
        runTest {
            fill(600)
            history.isOnline = false
            val offline = assertFailsWith<CloudFailure> { transcripts().concise(CHAT, null) }
            assertEquals(CloudFailure.Reason.Unreachable, offline.reason)
            history.isOnline = true
            history.refusals += 404
            val refused = assertFailsWith<CloudFailure> { transcripts().concise(CHAT, null) }
            assertEquals(CloudFailure.Reason.Refused, refused.reason)
            assertEquals(404, refused.status)
        }

    @Test
    fun `enough letters end the reading at a whole block, as on the Mac`() =
        runTest {
            fill(2500)
            history.edit(2400, payload(2400, "x".repeat(4_000_000)))
            val text = transcripts().full(CHAT, "Long")
            assertEquals(listOf("since 0", "range 2100-2600", "range 1600-2100", "range 1100-1600"), history.asked)
            assertTrue(text.isPartial)
            assertEquals(1000, text.count)
            assertEquals(2500, text.messageCount)
            assertTrue("\n\n---\n\n## User\n\nMessage 1500\n\n" in text.text)
        }

    @Test
    fun `a held session has the same end as a loaded one`() =
        runTest {
            fill(2500)
            history.edit(2400, payload(2400, "x".repeat(4_000_000)))
            val held = Transcript(history.revision, 2500, history.messages, null, null)
            assertEquals(transcripts().full(CHAT, "Long").text, transcripts().full(CHAT, "Long", held).text)
        }

    @Test
    fun `a short session with very long messages is whole`() =
        runTest {
            fill(700)
            history.edit(600, payload(600, "x".repeat(5_000_000)))
            val text = transcripts().full(CHAT, "Long")
            assertEquals(700, text.count)
            assertFalse(text.isPartial)
        }

    @Test
    fun `a transcript that is cut is partial`() =
        runTest {
            fill(150)
            for (index in 0 until 150) history.edit(index, payload(index, "$index " + "x".repeat(19_000)))
            val text = transcripts().full(CHAT, "Long")
            assertTrue(text.isPartial)
            assertTrue(text.count in 100..110)
        }

    @Test
    fun `no more than 200 blocks are read`() {
        val rows = List(200_500) { Message(it, "m$it", "text", "", 0) }
        assertEquals(500, TranscriptWindow.of(rows)?.first()?.index)
        assertEquals(null, TranscriptWindow.of(rows.take(199_999)))
    }

    @Test
    fun `cancelling ends the reading`() =
        runTest {
            fill(1200)
            val hold = CompletableDeferred<Unit>()
            val transcripts = transcripts()
            val copying = async { transcripts.full(CHAT, "Long") { if (it.read > 400) history.hold = hold } }
            runCurrent()
            val asked = history.asked.size
            copying.cancel()
            hold.complete(Unit)
            assertFailsWith<CancellationException> { copying.await() }
            runCurrent()
            assertEquals(asked, history.asked.size)
        }

    @Test
    fun `the head names the session, its workspace and the time`() =
        runTest {
            fill(1)
            val place = "cloud://${CHAT.workspace.organizationId}/${CHAT.workspace.workspaceId}"
            assertTrue(
                transcripts().concise(CHAT, " A title\n").text.startsWith(
                    "# A title\n\n$place · 2026-12-26T09:41Z · concise transcript\n\n---\n\n",
                ),
            )
            assertTrue(transcripts().full(CHAT, null).text.startsWith("# Untitled chat\n\n$place · "))
        }

    @Test
    fun `times are those of the phone, with a plain space`() =
        runTest {
            history.add()
            history.edit(0, wakeup(dueAt = 1_790_003_580_000))
            val american = transcripts(ZoneId.of("America/New_York")).full(CHAT, null).text
            assertTrue(american.endsWith("Woke up for “check the build” · due 11:13 AM\n"), american)
            val german = transcripts(ZoneId.of("Europe/Berlin"), Locale.GERMANY).full(CHAT, null).text
            assertTrue(german.endsWith("Woke up for “check the build” · due 17:13\n"), german)
        }

    @Test
    fun `only what is short enough goes to the clipboard`() {
        assertTrue(text("x".repeat(262_144)).fitsClipboard)
        assertFalse(text("x".repeat(262_145)).fitsClipboard)
        assertTrue(text("€".repeat(174_762)).fitsClipboard)
        assertFalse(text("€".repeat(174_763)).fitsClipboard)
    }

    @Test
    fun `a transcript doesn't tell its text in a log`() = assertFalse("private" in text("private").toString())

    private fun text(text: String) = TranscriptText(text, count = 1, messageCount = 1, isPartial = false)

    private fun fill(count: Int) {
        history.add(count)
        for (index in 0 until count) history.edit(index, payload(index, "Message $index"))
    }

    private fun payload(
        index: Int,
        text: String,
    ): String {
        val role = if (index % 2 == 0) "user" else "agent"
        return """{"id":"message-$index","kind":"text","createdAt":1,"role":"$role","text":"$text"}"""
    }

    private fun wakeup(dueAt: Long) =
        """{"id":"message-0","kind":"text","createdAt":1,"role":"agent","text":"","wakeupNotice":""" +
            """{"source":"loop_wakeup","reason":"check the build","scheduledFor":$dueAt}}"""

    private fun textOf(
        kind: TranscriptKind,
        indices: IntRange,
        title: String = "Long",
    ): String {
        val place = "cloud://${CHAT.workspace.organizationId}/${CHAT.workspace.workspaceId}"
        val head = "# $title\n\n$place · 2026-12-26T09:41Z · ${kind.wireName} transcript\n\n---"
        val parts = indices.map { (if (it % 2 == 0) "## User" else "## Assistant") + "\n\nMessage $it" }
        return (listOf(head) + parts).joinToString("\n\n", postfix = "\n")
    }

    private fun TestScope.transcripts(
        zone: ZoneId = ZoneOffset.UTC,
        locale: Locale = Locale.US,
    ) = Transcripts(
        history.client,
        Clock.fixed(Instant.parse("2026-12-26T09:41:30Z"), ZoneOffset.UTC),
        StandardTestDispatcher(testScheduler),
        { zone },
        { locale },
    )
}
