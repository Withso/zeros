package build.zeros.core.composer

import build.zeros.core.WireJson
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.encodeToJsonElement
import java.time.Instant
import java.time.LocalDateTime
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class OutgoingTest {
    private val now = LocalDateTime.of(2026, 12, 26, 9, 5, 7)

    private suspend fun outgoing(
        words: Words,
        vararg tiles: Tile,
        checkoutPath: String? = null,
    ) = Draft(words, tiles.asList()).outgoing(now, checkoutPath) { chat, _ -> "The words of ${chat.chatId}" }

    private fun ready(
        content: TileContent,
        path: String? = null,
    ) = Tile("tile-1", content, TileState.Ready(path))

    private fun json(text: String): JsonElement = WireJson.parseToJsonElement(text)

    /** The file that a tile became, as the workspace saves it. */
    private suspend fun carried(content: TileContent): Pair<String, String> {
        val sent = outgoing(Words("look"), ready(content))
        val file = assertIs<PromptPart.File>(sent.prompt.last()).resource
        val listed = checkNotNull(sent.bubble?.attachments).single()
        assertEquals("text/plain", file.mimeType)
        val text = Base64.getDecoder().decode(file.blob).decodeToString()
        // Both name the same file, and its path is one that the Mac can open.
        assertEquals(".context/local/attachments/${file.uri.removePrefix("zeros-attachment://")}", listed.diskPath)
        assertTrue(
            Regex("""\.context/local/attachments/[a-zA-Z0-9_-]{1,128}/[a-zA-Z0-9._-]+""").matches(listed.diskPath),
        )
        assertEquals(text.toByteArray().size.toLong(), listed.size)
        return listed.name to text
    }

    @Test
    fun `plain words are only words`() =
        runTest {
            val sent = outgoing(Words("  Fix the row.\n"))

            assertEquals(Outgoing("Fix the row.", listOf(PromptPart.Text("Fix the row.")), null), sent)
        }

    @Test
    fun `files and folders stay pills in the chat, the rest is text`() =
        runTest {
            val words =
                Words(
                    "\uE000 change \uE001 and \uE002 as in \uE003",
                    mapOf(
                        '\uE000' to Pill.Skill("zeros-ui", "zeros-ui", null),
                        '\uE001' to Pill.File("desktop/run-stream.tsx"),
                        '\uE002' to Pill.Folder("desktop/loading"),
                        '\uE003' to
                            Pill.PullRequest(
                                1598,
                                "Loader for working rows",
                                "https://github.com/withso/zeros/pull/1598",
                            ),
                    ),
                )
            val sent = outgoing(words)
            val text = "/zeros-ui change `desktop/run-stream.tsx` and `desktop/loading/` as in #1598"

            assertEquals(listOf(PromptPart.Text(text)), sent.prompt)
            assertEquals(
                json(
                    """{"retryText":"$text","displayText":"$text","segments":[
                        {"type":"text","text":"/zeros-ui change "},
                        {"type":"mention","label":"run-stream.tsx","path":"desktop/run-stream.tsx","kind":"file"},
                        {"type":"text","text":" and "},
                        {"type":"mention","label":"loading/","path":"desktop/loading","kind":"folder"},
                        {"type":"text","text":" as in #1598"}]}""",
                ),
                WireJson.encodeToJsonElement(sent.bubble),
            )
            // Without a file or a folder the text says it all.
            assertNull(outgoing(Words("run \uE000", mapOf('\uE000' to Pill.Command("review")))).bubble)
        }

    @Test
    fun `a file in the workspace is named to the agent as the Mac names it`() =
        runTest {
            val path = ".context/attachments/upload-1/spec.md"
            val spec = TileContent.File("my \"spec\".md", "text/markdown", 4096, "/phone/spec")
            val sent = outgoing(Words("read this"), ready(spec, path))

            assertEquals(
                json(
                    """[{"type":"text","text":"read this"},
                        {"type":"text","text":"Attached file: \"my \\\"spec\\\".md\" (text/markdown)\nPath: \"$path\"\nRead this file with the appropriate tools; inspect the portions needed for the request."}]""",
                ),
                WireJson.encodeToJsonElement(sent.prompt),
            )
            val file =
                """"name":"my \"spec\".md","mimeType":"text/markdown","kind":"file","delivery":"reference","size":4096,
                    "diskPath":"$path","attachmentId":"upload-1""""
            assertEquals(
                json(
                    """{"retryText":"read this","displayText":"read this","attachments":[{$file}],
                        "segments":[{"type":"attachment",$file},{"type":"text","text":"read this"}]}""",
                ),
                WireJson.encodeToJsonElement(sent.bubble),
            )
        }

    @Test
    fun `a picture without words sends no empty text`() =
        runTest {
            val picture = TileContent.File("Screenshot.png", "image/png", 9, "/phone/shot")
            val sent =
                outgoing(
                    Words(" \n"),
                    ready(picture, ".context/attachments/u/Screenshot.png"),
                    checkoutPath = "/home/user/work/zeros/",
                )

            val part = assertIs<PromptPart.Text>(sent.prompt.single())
            assertEquals(
                listOf(
                    "Attached file: \"Screenshot.png\" (image/png)",
                    "Path: \"/home/user/work/zeros/.context/attachments/u/Screenshot.png\"",
                    "Open this image with an image-reading tool before using it.",
                ),
                part.text.lines(),
            )
            // An empty text here keeps the words for the agent out of the chat.
            assertEquals("", sent.bubble?.displayText)
            val listed = sent.bubble?.attachments?.single()
            assertEquals(PromptAttachment.Kind.Image, listed?.kind)
            assertEquals(".context/attachments/u/Screenshot.png", listed?.diskPath)
        }

    @Test
    fun `a faulty tile stays behind and one that is still on its way can't be sent`() =
        runTest {
            val film = TileContent.File("film.mov", "video/quicktime", 600_000_000, "/phone/film")

            assertNull(outgoing(Words("go"), Tile("a", film, TileState.TooLarge)).bubble)
            assertFailsWith<IllegalStateException> { outgoing(Words("go"), Tile("a", film, TileState.Uploading(1))) }
        }

    @Test
    fun `long pasted text is a file, uploaded or carried by the message`() =
        runTest {
            val pasted = TileContent.PastedText("a long text", "Pasted text.txt")

            assertEquals("Pasted text.txt" to "a long text", carried(pasted))
            val uploaded = outgoing(Words(), ready(pasted, ".context/attachments/u/Pasted_text.txt"))
            assertIs<PromptPart.Text>(uploaded.prompt.single())
            assertEquals(
                PromptAttachment.Kind.Text,
                uploaded.bubble
                    ?.attachments
                    ?.single()
                    ?.kind,
            )
            assertEquals(
                11,
                uploaded.bubble
                    ?.attachments
                    ?.single()
                    ?.size,
            )
        }

    @Test
    fun `a quote is a file with the words that were chosen`() =
        runTest {
            assertEquals(
                "chat-selection-2026-12-26_09-05-07.txt" to "Use **one** curve.",
                carried(TileContent.Quote("message-1", "Use **one** curve.")),
            )
        }

    @Test
    fun `a review comment says who, where and what`() =
        runTest {
            val url = "https://github.com/withso/zeros/pull/42#discussion_r1"
            val comment = TileContent.Comment("c1", "maya", "Rename this. \n", "src/login.ts", 18, url)

            assertEquals(
                "pr42-login.ts-L18.md" to
                    "# GitHub PR withso/zeros#42 thread comment by maya\n\n" +
                    "File: `src/login.ts:18`\nLink: $url\n\nRename this.\n",
                carried(comment),
            )
            assertEquals(
                "pr42-comment-maya.md" to
                    "# GitHub PR withso/zeros#42 conversation comment by maya\n\nLink: $url\n\nRename this.\n",
                carried(comment.copy(path = null, line = null)),
            )
            assertEquals(
                "login.ts.md" to "# Private workspace note by maya\n\nFile: `src/login.ts`\n\nRename this.\n",
                carried(comment.copy(line = null, url = null)),
            )
            assertEquals(
                "comment-github.md",
                carried(comment.copy(author = "\u767D", path = null, url = "not an address")).first,
            )
        }

    @Test
    fun `another chat is a file with its words`() =
        runTest {
            val chat = TileContent.Chat("w", "chat-2", "Working rows: the loader!")

            assertEquals("working-rows-the-loader.concise.txt" to "The words of chat-2", carried(chat))
            assertEquals("chat.concise.txt", carried(chat.copy(title = "\u767D")).first)
        }

    @Test
    fun `the same words make the same file and other words another`() =
        runTest {
            suspend fun id(text: String) =
                outgoing(Words(), ready(TileContent.Quote("m", text)))
                    .bubble
                    ?.attachments
                    ?.single()
                    ?.attachmentId

            assertEquals(id("one"), id("one"))
            assertFalse(id("one") == id("two"))
        }

    @Test
    fun `a chat is written as the Mac copies it`() {
        val turns =
            listOf(
                ChatTurn("Fix the row", listOf("spec.md (text/markdown)"), listOf("Fixed it.\n", " ")),
                ChatTurn(null, answers = listOf("The checks are green.")),
                ChatTurn(null),
            )

        assertEquals(
            """
            # Working rows

            2026-12-26T09:05Z · concise transcript

            ---

            ## User

            Fix the row

            Attachments: spec.md (text/markdown)

            ## Assistant

            Fixed it.

            ## Assistant

            The checks are green.

            """.trimIndent(),
            conciseTranscript("Working rows", turns, Instant.parse("2026-12-26T09:05:07Z"), room = 1_000),
        )
        assertTrue(conciseTranscript(" ", emptyList(), Instant.EPOCH, room = 0).startsWith("# Untitled chat\n"))
    }

    @Test
    fun `a chat that is too long keeps its newest part`() {
        val turns = (1..150).map { ChatTurn("$it " + "ä".repeat(30_000)) }
        val text = conciseTranscript("Long", turns, Instant.EPOCH, room = 190_000)

        assertTrue(text.encodeToByteArray().size in 150_000..190_000)
        assertTrue("_… earlier messages omitted" in text)
        assertTrue("## User\n\n150 " in text)
        assertFalse("## User\n\n1 ä" in text)
        assertTrue("more characters)" in text)
    }

    @Test
    fun `the end of a turn that is too long is better than nothing`() {
        val turns =
            listOf(
                ChatTurn("Fix it"),
                ChatTurn(
                    "And now?",
                    answers =
                        listOf("\uD83D\uDE80".repeat(5_000) + "Done"),
                ),
            )
        val text = conciseTranscript("Long", turns, Instant.EPOCH, room = 1_000)

        assertTrue(text.encodeToByteArray().size in 990..1_000)
        assertTrue(text.endsWith("\uD83D\uDE80Done\n"))
        assertTrue("_… earlier messages omitted" in text)
        assertFalse("\uFFFD" in text.encodeToByteArray().decodeToString())
    }

    /** The server refuses more than that. */
    @Test
    fun `however long its chats are, a message has 256 KiB at most`() =
        runTest {
            val words = Words("Look \"here\"\nand there. ".repeat(1_000))
            val tiles =
                List(3) { Tile("chat-$it", TileContent.Chat("w", "$it", "Working rows"), TileState.Ready()) } +
                    Tile("quote", TileContent.Quote("m", "Said ".repeat(2_000)), TileState.Ready()) +
                    List(20) {
                        val name = "a-photo-of-the-rows-$it.jpg"
                        val file = TileContent.File(name, "image/jpeg", 2_000_000, "/copies/$it")
                        Tile("file-$it", file, TileState.Ready(".context/local/attachments/file-$it/$name"))
                    }
            val turns = List(500) { ChatTurn("$it " + "a".repeat(3_000)) }
            val sent =
                Draft(words, tiles).outgoing(now) { chat, room ->
                    conciseTranscript(chat.title, turns, Instant.EPOCH, room)
                }

            val size = WireJson.encodeToString(sent.prompt).length + WireJson.encodeToString(sent.bubble).length
            assertTrue(size in 180 * 1024..256 * 1024 - 1_000, "$size")
        }
}
