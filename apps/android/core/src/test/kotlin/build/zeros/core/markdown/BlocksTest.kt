package build.zeros.core.markdown

import kotlin.test.Test
import kotlin.test.assertEquals

class BlocksTest {
    private fun paragraph(vararg words: Span) = Block.Paragraph(words.toList())

    private fun paragraph(text: String) = paragraph(Span(text))

    private fun bold(text: String) = Span(text, isStrong = true)

    private fun item(
        text: String,
        isDone: Boolean? = null,
    ) = Item(listOf(paragraph(text)), isDone)

    private fun assertBlocks(
        text: String,
        vararg blocks: Block,
    ) = assertEquals(blocks.toList(), blocksOf(text), text)

    @Test
    fun `an answer with headings, links, a quote and lists`() {
        val text =
            """
            ## Session on both phones

            See [the list](https://example.com/list) and [#1598](https://github.com/example/zeros/pull/1598).

            > Same words on both.

            ### What comes first

            1. Read a chat, also **without a network**
            2. Send, *queue* and ~~stop~~

            ---

            - [x] Read the chat
            - [ ] Draw every frame, start with [Session-01](frames/Session-01)
            """.trimIndent()
        assertBlocks(
            text,
            Block.Heading(2, listOf(Span("Session on both phones"))),
            paragraph(
                Span("See "),
                Span("the list", target = Target.Web("https://example.com/list")),
                Span(" and "),
                Span("#1598", target = Target.Web("https://github.com/example/zeros/pull/1598")),
                Span("."),
            ),
            Block.Quote(listOf(paragraph("Same words on both."))),
            Block.Heading(3, listOf(Span("What comes first"))),
            Block.Items(
                listOf(
                    Item(listOf(paragraph(Span("Read a chat, also "), bold("without a network")))),
                    Item(
                        listOf(
                            paragraph(
                                Span("Send, "),
                                Span("queue", isSlanted = true),
                                Span(" and "),
                                Span("stop", isStruck = true),
                            ),
                        ),
                    ),
                ),
                first = 1,
            ),
            Block.Line,
            Block.Items(
                listOf(
                    item("Read the chat", isDone = true),
                    Item(
                        listOf(
                            paragraph(
                                Span("Draw every frame, start with "),
                                Span("Session-01", target = Target.File("frames/Session-01")),
                            ),
                        ),
                        isDone = false,
                    ),
                ),
                first = null,
            ),
        )
    }

    @Test
    fun `code keeps its lines and says its language`() {
        assertBlocks("```swift\nA(\n  b: true\n)\n```", Block.Code("swift", "A(\n  b: true\n)"))
        assertBlocks("~~~\n\na\n\n~~~", Block.Code(null, "\na\n"))
        assertBlocks("    a\n      b", Block.Code(null, "a\n  b"))
        assertBlocks("```ts title=\"a.ts\"\n**a**\n```", Block.Code("ts", "**a**"))
        assertBlocks("```c++\n```", Block.Code("c++", ""))
        assertBlocks("```kotlin:app/Row.kt\na\n```", Block.Code("kotlin", "a"))
        assertBlocks("```12:20:app/Row.kt\na\n```", Block.Code("kotlin", "a"))
        assertBlocks(
            "1. a\n   ```\n   b\n   ```",
            Block.Items(listOf(Item(item("a").blocks + Block.Code(null, "b"))), 1),
        )
    }

    @Test
    fun `every row of a table has as many cells as its head`() {
        fun cells(vararg texts: String) = texts.map { if (it.isEmpty()) emptyList() else listOf(Span(it)) }
        assertBlocks(
            "The last run:\n\n| Check | Time |\n|:--|--:|\n| Unit tests | 48s |\n| Lint |\n| a | b | c |\n\nDone.",
            paragraph("The last run:"),
            Block.Table(
                head = cells("Check", "Time"),
                rows = listOf(cells("Unit tests", "48s"), cells("Lint", ""), cells("a", "b")),
            ),
            paragraph("Done."),
        )
        val (table) = blocksOf("| a |\n|---|\n| **b** `c \\| d`<br>e |").filterIsInstance<Block.Table>()
        assertEquals(
            listOf(bold("b"), Span(" "), Span("c | d", isCode = true), Span("\ne")),
            table.rows.single().single(),
        )
    }

    @Test
    fun `single line breaks stay, as in the Mac app`() {
        assertBlocks("1\n2  \n3\\\n4", paragraph("1\n2\n3\n4"))
        assertBlocks("a\r\nb\r\n\r\nc", paragraph("a\nb"), paragraph("c"))
        assertBlocks("- a\n  b", Block.Items(listOf(item("a\nb")), first = null))
    }

    @Test
    fun `lists keep their first number and can stand in each other`() {
        assertBlocks("7. a\n8. b", Block.Items(listOf(item("a"), item("b")), first = 7))
        val inner = Block.Items(listOf(item("b", isDone = true)), first = null)
        assertBlocks("- a\n  - [X] b", Block.Items(listOf(Item(item("a").blocks + inner)), first = null))
    }

    @Test
    fun `styles add up and words that look the same are one piece`() {
        assertBlocks(
            "a **b *c* `d`** \\*e\\* &amp; f_g_h",
            paragraph(
                Span("a "),
                bold("b "),
                Span("c", isStrong = true, isSlanted = true),
                bold(" "),
                Span("d", isStrong = true, isCode = true),
                Span(" *e* & f_g_h"),
            ),
        )
    }

    @Test
    fun `a picture stands on its own, wherever it was written`() {
        val picture = Block.Picture("shots/home.png", "Home")
        assertBlocks("![Home](shots/home.png)", picture)
        assertBlocks(
            "Here it is: ![Home](./shots/home.png)\nBetter?",
            paragraph("Here it is:"),
            picture,
            paragraph("Better?"),
        )
        assertBlocks("- a\n\n  ![Home](shots/home.png)", Block.Items(listOf(Item(item("a").blocks + picture)), null))
        assertBlocks("![](https://example.com/a?b=c)", Block.Picture("https://example.com/a?b=c", ""))
        assertBlocks("![dot](data:image/png;base64,AA==)", Block.Picture("data:image/png;base64,AA==", "dot"))
    }

    @Test
    fun `a picture that can't stand there or can't be read is its description`() {
        assertBlocks("![A chart](shots/%2E%2E/secret.png) of it", paragraph("A chart of it"))
        assertBlocks("![A chart](zeros://chart.png)", paragraph("A chart"))
        assertBlocks(
            "[![Build](https://example.com/badge.svg)](https://example.com/build)",
            paragraph(Span("Build", target = Target.Web("https://example.com/build"))),
        )
        assertBlocks(
            "# The ![new](a.png) look",
            Block.Heading(1, listOf(Span("The "), Span("new", target = Target.File("a.png")), Span(" look"))),
        )
    }

    @Test
    fun `HTML is never followed, only its words are shown`() {
        assertBlocks("a <b>b</b><br>c <!-- hidden --> d", paragraph("a b\nc  d"))
        assertBlocks("<script>alert('a')</script>\n\nb", paragraph("b"))
        assertBlocks("<!-- hidden\n\nstill -->\n\na", paragraph("a"))
        assertBlocks(
            "<details open>\n<summary>More &amp; more</summary>\n\nThe **rest**\n\n</details>",
            paragraph("More & more"),
            paragraph(Span("The "), bold("rest")),
        )
        assertBlocks("<table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>", paragraph("a b\nc"))
        assertBlocks("<div onclick=\"a()\"\n", *emptyArray())
    }

    @Test
    fun `what only looks like a tag stays`() {
        assertBlocks("Option<String> and <your-name>", paragraph("Option<String> and <your-name>"))
        assertBlocks("1 < 2 and a<b", paragraph("1 < 2 and a<b"))
    }

    @Test
    fun `a note of GitHub is a quote with a title`() {
        assertBlocks("> [!NOTE]\n> Check it.", Block.Quote(listOf(paragraph(bold("Note")), paragraph("Check it."))))
        val list = Block.Items(listOf(item("a")), first = null)
        assertBlocks("> [!warning]\n> - a", Block.Quote(listOf(paragraph(bold("Warning")), list)))
        assertBlocks("> [!DANGER]\n> a", Block.Quote(listOf(paragraph("[!DANGER]\na"))))
        assertBlocks("> [!NOTE] a", Block.Quote(listOf(paragraph("[!NOTE] a"))))
    }

    @Test
    fun `math and numbers of pull requests stay as they were written`() {
        assertBlocks("\$x^2\$ in #123", paragraph("\$x^2\$ in #123"))
    }

    @Test
    fun `nothing gives nothing`() {
        for (text in listOf("", " \n\n ", "<!-- -->", "#", ">", "[a]: https://example.com")) assertBlocks(text)
        assertBlocks(
            "[a]\n\n[a]: https://example.com",
            paragraph(Span("a", target = Target.Web("https://example.com"))),
        )
    }
}
