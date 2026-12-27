package build.zeros.core.markdown

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class TargetsTest {
    private fun spans(text: String) = blocksOf(text).filterIsInstance<Block.Paragraph>().single().words

    private fun link(address: String) =
        spans("[words]($address)").single().also { assertEquals("words", it.text) }.target

    private fun code(text: String) = spans("`$text`").single()

    @Test
    fun `only addresses that a browser or a mail app opens are links`() {
        for (address in listOf("https://example.com/a?b=c#d", "HTTP://localhost:3000", "mailto:a@example.com")) {
            assertEquals(Target.Web(address), link(address))
        }
        assertEquals(Target.Web("https://example.com/a%20b"), link("<https://example.com/a b>"))
        for (address in listOf(
            "javascript:alert(1)",
            "zeros://chat/1",
            "intent://a#Intent;end",
            "ftp://example.com/a",
            "content://a/b",
            "tel:123",
            "localhost:3000",
            "http:example.com",
            "https://",
            "https://example.com@evil.example",
            "mailto:",
            "//example.com/a",
            "#part",
            "a?b=c",
        )) {
            assertNull(link(address), address)
        }
    }

    @Test
    fun `addresses in the words are links, but not with another scheme`() {
        assertEquals(
            listOf(
                Span("See "),
                Span("https://example.com/a_b_c", target = Target.Web("https://example.com/a_b_c")),
                Span(", "),
                Span("www.example.com", target = Target.Web("http://www.example.com")),
                Span(" or "),
                Span("a@example.com", target = Target.Web("mailto:a@example.com")),
                Span(". Not zeros://chat/1 or `", target = null).copy(text = ". Not zeros://chat/1"),
            ),
            spans("See https://example.com/a_b_c, www.example.com or <a@example.com>. Not zeros://chat/1"),
        )
        assertEquals(Span("https://example.com/a.ts", isCode = true), code("https://example.com/a.ts"))
    }

    @Test
    fun `a link to a file of the workspace names its path and line`() {
        assertEquals(Target.File("App/Row.swift"), link("App/Row.swift"))
        assertEquals(Target.File("App/Row.swift"), link("./App/Row.swift"))
        assertEquals(Target.File("/work/App/Row.swift", 12), link("/work/App/Row.swift:12"))
        assertEquals(Target.File("App/Row.swift", 12), link("App/Row.swift:12:4"))
        assertEquals(Target.File("App/Row.swift", 12), link("App/Row.swift:12-20"))
        assertEquals(Target.File("App/Row.swift", 12), link("App/Row.swift#L12"))
        assertEquals(Target.File("App/Row.swift", 12), link("App/Row.swift#L12-L20"))
        assertEquals(Target.File("docs/a.md"), link("docs/a.md#setup"))
        assertEquals(Target.File("App/Row.swift"), link("App/Row.swift:0"))
        assertEquals(Target.File("/work/My report.pdf"), link("file:///work/My%20report.pdf"))
        assertEquals(Target.File("Makefile"), link("Makefile"))
        assertEquals(Target.File("Küche/a.md"), link("K%C3%BCche/a.md"))
    }

    @Test
    fun `a path that leaves the workspace or is none opens nothing`() {
        for (address in listOf(
            "$UP/secret.ts",
            "a/%2e%2e/secret.ts",
            "~/notes.md",
            "file://other-host/a.md",
            "file:a.md",
            "C:\\\\a.ts",
            "a%00.png",
            "a%FF.png",
            "a%2.png",
            "/",
            "a:b.ts",
        )) {
            assertNull(link(address), address)
        }
    }

    @Test
    fun `code that is the name of a file is a sign with its name`() {
        assertEquals(Span("Row.swift", target = Target.File("App/Row.swift")), code("App/Row.swift"))
        assertEquals(
            Span("Row.swift:12", target = Target.File("/work/App/Row.swift", 12)),
            code("/work/App/Row.swift:12"),
        )
        assertEquals(Span("a.test.TS", target = Target.File("a.test.TS")), code("a.test.TS"))
        for (text in listOf(
            "PuzzleGlyph",
            "a.b",
            "e.g.",
            ".env",
            "@scope/package",
            "$UP/a.ts",
            "~/a.ts",
            "a//b.ts",
            "App/",
            "cat App/Row.swift",
            "pnpm test",
            "*.swift",
        )) {
            assertEquals(Span(text, isCode = true), code(text))
        }
    }

    @Test
    fun `the words of a link to a file are one sign`() {
        val file = Target.File("App/Row.swift")
        assertEquals(listOf(Span("Row.swift", target = file)), spans("[`App/Row.swift`](App/Row.swift)"))
        assertEquals(listOf(Span("the new row", target = file)), spans("[the **new** row](App/Row.swift)"))
        assertEquals(listOf(Span("Row.swift", target = file)), spans("[](App/Row.swift)"))
        assertEquals(
            listOf(Span("a", target = file), Span("a", target = file)),
            spans("[a](App/Row.swift)[a](App/Row.swift)"),
        )
        assertEquals(listOf(Span("a", isStrong = true, target = file)), spans("**[a](App/Row.swift)**"))
    }

    @Test
    fun `code in a link to the web keeps its look`() {
        val web = Target.Web("https://example.com")
        assertEquals(
            listOf(Span("a.ts", isCode = true, target = web), Span(" here", target = web)),
            spans("[`a.ts` here](https://example.com)"),
        )
    }

    @Test
    fun `the name of a file says whether the app can draw it`() {
        assertEquals(
            listOf("a.PNG", "shots/b.webp"),
            listOf("a.PNG", "shots/b.webp", "logo.svg", "png").filter(::isPicture),
        )
    }

    private companion object {
        /** By name, because the repository's checks take a written out path for a file that Android is built from. */
        const val UP = ".."
    }
}
