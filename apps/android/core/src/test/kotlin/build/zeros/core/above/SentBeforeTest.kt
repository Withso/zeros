package build.zeros.core.above

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.chat.Message
import build.zeros.core.send.AttachmentKind
import build.zeros.core.send.PromptAttachment
import build.zeros.core.send.PromptBubble
import build.zeros.core.send.PromptPart
import build.zeros.core.send.PromptSegment
import build.zeros.core.send.PromptSpeed
import build.zeros.core.send.SendOptions
import build.zeros.core.trouble.TurnRecord
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** What a message of the transcript says when it goes once more. */
class SentBeforeTest {
    @Test
    fun `continuing work keeps one preamble and the original words through another retry`() {
        val content = checkNotNull(sent(""""text":"Fix it"""").content)
        val continued = content.continued(true, "Continue")
        val words = TurnRecord.CONTINUATION + "Fix it"
        assertEquals(listOf<PromptPart>(PromptPart.Text(words)), continued.parts)
        assertEquals(PromptBubble(retryText = words, displayText = "Continue"), continued.bubble)
        assertEquals(continued, continued.continued(true, "Continue"))
        assertEquals(continued, continued.continued(false, "Continue"))
    }

    @Test
    fun retryKeepsEachAttachmentOnceById() {
        val first = """{"name":"a.png","kind":"image","mimeType":"image/png","diskPath":"a","attachmentId":"a"}"""
        val part = """{"type":"attachment","name":"a.png","kind":"image",
            "mimeType":"image/png","diskPath":"b","attachmentId":"b"}"""
        val saved = sent(""""text":"Look","attachments":[$first],"segments":[$part,$part]""")
        assertEquals(
            listOf("a", "b"),
            saved.content
                ?.bubble
                ?.attachments
                ?.map { it.attachmentId },
        )
    }

    @Test
    fun aSegmentOnlyPhotoSurvivesAChangeOfModel() {
        val photo =
            """{"type":"attachment","name":"a.png","kind":"image","mimeType":"image/png","diskPath":".context/a.png"}"""
        val content = checkNotNull(sent(""""text":"Look","segments":[$photo]""").content).continued(false, "Continue")
        assertEquals(
            ".context/a.png",
            content.bubble
                ?.attachments
                ?.single()
                ?.diskPath,
        )
        assertEquals(true, content.parts.any { it is PromptPart.Text && ".context/a.png" in it.text })
        assertNull(
            sent(
                """"text":"Look","segments":[{"type":"attachment","name":"a.png","kind":"image","mimeType":"image/png"}]""",
            ).content,
        )
    }

    private fun sent(
        fields: String,
        kind: String = "text",
    ) = SentBefore(Message(0, "u1", kind, """{"role":"user",$fields}""", 1))

    @Test
    fun `plain words are all there is`() {
        val content = checkNotNull(sent(""""text":"Fix it"""").content)
        assertEquals(listOf<PromptPart>(PromptPart.Text("Fix it")), content.parts)
        assertNull(content.bubble)
    }

    @Test
    fun `the words that the agent read go again, and the bubble looks as before`() {
        val segments = """[{"type":"text","text":"Fix it"}]"""
        val content = sent(""""text":"Fix it","retryText":"Fix it in /a/b.kt","segments":$segments""").content
        assertEquals(listOf<PromptPart>(PromptPart.Text("Fix it in /a/b.kt")), content?.parts)
        val bubble = PromptBubble("Fix it in /a/b.kt", "Fix it", segments = listOf(PromptSegment.Text("Fix it")))
        assertEquals(bubble, content?.bubble)
    }

    @Test
    fun `what a button wrote goes again as from the button`() {
        val bubble =
            sent(
                """"text":"Create PR","retryText":"Look at the changes","autoAction":"create-pr"""",
            ).content?.bubble
        assertEquals("create-pr", bubble?.autoAction)
        val sent = """{"retryText":"Look at the changes","displayText":"Create PR","autoAction":"create-pr"}"""
        assertEquals(sent, WireJson.encodeToString(bubble))
        assertEquals("""{"displayText":"Fix it"}""", WireJson.encodeToString(PromptBubble(displayText = "Fix it")))
    }

    @Test
    fun `files in the workspace are named as the Mac names them`() {
        val image =
            PromptAttachment("a \"b\".png", "image/png", AttachmentKind.Image, "reference", diskPath = "/w/a.png")
        val files =
            """"attachments":[{"name":"a \"b\".png","mimeType":"image/png","kind":"image","delivery":"reference",
            "diskPath":"/w/a.png"},{"name":"c.pdf","mimeType":"application/pdf","kind":"file","diskPath":"/w/c.pdf"}]"""
        val content = checkNotNull(sent(""""text":"",$files""").content)
        assertEquals(
            listOf<PromptPart>(
                PromptPart.Text(
                    "Attached file: \"a \\\"b\\\".png\" (image/png)\nPath: \"/w/a.png\"\n" +
                        "Open this image with an image-reading tool before using it.",
                ),
                PromptPart.Text(
                    "Attached file: \"c.pdf\" (application/pdf)\nPath: \"/w/c.pdf\"\n" +
                        "Read this file with the appropriate tools; inspect the portions needed for the request.",
                ),
            ),
            content.parts,
        )
        assertEquals(image, content.bubble?.attachments?.first())
        val retry = content.continued(false, "Continue")
        assertEquals(content.parts, retry.parts)
        assertEquals(content.bubble?.attachments, retry.bubble?.attachments)
    }

    @Test
    fun `files that the transcript only names can't go again, but the words are known`() {
        for (files in listOf("""[{"name":"a","mimeType":"b","kind":"file"}]""", """[{"name":1}]""", "[1]")) {
            val message = sent(""""text":"Look","attachments":$files""")
            assertNull(message.content)
            assertEquals("Look", message.text)
        }
    }

    @Test
    fun `odd fields are left out`() {
        for (odd in listOf("null", "1", "[]", "{}", "\"x\"")) {
            val message = sent(""""text":"Fix it","attachments":$odd,"segments":$odd,"turnSummary":$odd""")
            assertEquals(listOf<PromptPart>(PromptPart.Text("Fix it")), message.content?.parts)
            assertNull(message.options)
        }
        assertNull(sent(""""text":1""").content)
    }

    @Test
    fun `only what a person wrote counts`() {
        assertNull(sent(""""text":"Fix it"""", kind = "tool").content)
        assertNull(SentBefore(Message(0, "a", "text", """{"role":"agent","text":"Hi"}""", 1)).content)
        assertNull(SentBefore(Message(0, "a", "text", "no JSON", 1)).content)
    }

    @Test
    fun `what a turn ran with`() {
        fun options(summary: String) = sent(""""text":"","turnSummary":$summary""").options
        assertEquals(
            SendOptions(AgentId.Codex, "m", "high"),
            options("""{"agentId":"codex","run":{"model":"m","effort":"high"}}"""),
        )
        assertEquals(SendOptions(AgentId.Codex), options("""{"agentId":"codex","run":{"model":"","effort":7}}"""))
        assertEquals(PromptSpeed.Off, options("""{"agentId":"codex","run":{"speed":"off"}}""")?.speed)
        assertEquals(PromptSpeed.Fast, options("""{"agentId":"codex","run":{"speed":"fast"}}""")?.speed)
        assertEquals(PromptSpeed.Inherited, options("""{"agentId":"codex","run":{"speed":"later"}}""")?.speed)
        assertNull(options("""{"agentId":"a new one"}"""))
        assertEquals("claude", ServerValue.Known(AgentId.Claude).wireName)
        assertEquals("a new one", ServerValue.Unknown("a new one").wireName)
    }
}
