package build.zeros.core.transcripts

import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.DynamicTest.dynamicTest
import org.junit.jupiter.api.TestFactory
import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class TranscriptDocumentTest {
    @TestFactory
    fun `every sample is the text that the Mac copies`(): List<DynamicTest> =
        TranscriptSample.names.flatMap { name ->
            TranscriptKind.entries.map { kind ->
                dynamicTest("$name, ${kind.wireName}") {
                    val text = written(name, kind).text
                    val expected = TranscriptSample.expected(name, kind)
                    val isLong = TranscriptSample.isLong(name, kind)
                    assertEquals(expected, if (isLong) fingerprint(text) else TranscriptSample.visible(text))
                }
            }
        }

    @Test
    fun `there are samples`() = assertTrue(TranscriptSample.names.size >= 17)

    @Test
    fun `a full transcript counts messages and a concise one turns`() {
        assertEquals(26, written("conversation", TranscriptKind.Full).count)
        assertEquals(3, written("conversation", TranscriptKind.Concise).count)
        assertEquals(0, written("empty", TranscriptKind.Full).count)
        assertFalse(written("conversation", TranscriptKind.Full).isCut)
    }

    @Test
    fun `what is too long loses its beginning and says so`() {
        val full = written("too-long", TranscriptKind.Full)
        assertTrue(full.isCut)
        assertEquals(113, full.count)
        assertTrue(full.text.length <= 2_000_200)
        assertTrue("\n\n_… earlier messages omitted (transcript too large to copy in full)._\n\n" in full.text)
        assertFalse("Answer 1.1 " in full.text)
        assertTrue("Answer 9.13 " in full.text)
    }

    @Test
    fun `one turn that is too long loses its end`() {
        val concise = written("one-turn-too-long", TranscriptKind.Concise)
        assertTrue(concise.isCut)
        assertEquals(1, concise.count)
        assertTrue("## User\n\nEverything at once\n\n## Assistant\n\nPart 1 " in concise.text)
        assertTrue(concise.text.endsWith("\n…\n"))
    }

    private fun written(
        name: String,
        kind: TranscriptKind,
    ): TranscriptDocument.Written {
        val sample = TranscriptSample.read(name)
        val workspace = TranscriptSample.CHAT.workspace
        val folder = "cloud://${workspace.organizationId}/${workspace.workspaceId}"
        val head = TranscriptHead(sample.title, folder, Instant.ofEpochMilli(sample.exportedAt))
        val clock = DateTimeFormatter.ofPattern("h:mm a", Locale.US).withZone(ZoneOffset.UTC)
        val document = TranscriptDocument(kind, head) { clock.format(Instant.ofEpochMilli(it)) }
        return document.write(sample.rows.mapNotNull(TranscriptRows::entry))
    }

    private fun fingerprint(text: String): String =
        MessageDigest.getInstance("SHA-256").digest(text.encodeToByteArray()).joinToString("") { "%02x".format(it) }
}
