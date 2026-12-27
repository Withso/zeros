package build.zeros.core.markdown

import java.lang.management.ManagementFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.nanoseconds
import kotlin.time.Duration.Companion.seconds

class LimitsTest {
    private val megabyte = 1_000_000

    private fun filled(
        piece: String,
        length: Int = megabyte,
    ) = piece.repeat(length / piece.length)

    /** On the small stack that a thread of the app has. Only its own work counts, because other tests run beside it. */
    private fun <T> inTime(
        name: String,
        work: () -> T,
    ): T {
        var result: Result<T>? = null
        var time = 0L
        val read = {
            result = runCatching(work)
            time = ManagementFactory.getThreadMXBean().currentThreadCpuTime
        }
        Thread(null, read, "reader", 512 * 1024).apply { start() }.join()
        assertTrue(time.nanoseconds < 3.seconds, "$name took ${time.nanoseconds}")
        return result!!.getOrThrow()
    }

    private fun read(text: String): List<Block> {
        val name = "\"${text.take(12)}\""
        inTime(name) { blocksOf(text, isBeingWritten = true) }
        return inTime(name) { blocksOf(text) }
    }

    private fun depth(blocks: List<Block>): Int =
        blocks.maxOfOrNull { block ->
            when (block) {
                is Block.Quote -> 1 + depth(block.blocks)
                is Block.Items -> 1 + (block.items.maxOfOrNull { depth(it.blocks) } ?: 0)
                else -> 0
            }
        } ?: 0

    @Test
    fun `a very long text ends plain and loses nothing`() {
        val blocks = read(filled("The **row** is new.\n\n"))
        assertEquals(megabyte / 21, blocks.size)
        val row = listOf(Span("The "), Span("row", isStrong = true), Span(" is new."))
        assertEquals(Block.Paragraph(row), blocks.first())
        assertEquals(Block.Paragraph(listOf(Span("The **row** is new."))), blocks.last())
        val line = read("a".repeat(megabyte))
        assertEquals(
            megabyte,
            line.sumOf {
                (it as Block.Paragraph)
                    .words
                    .single()
                    .text.length
            },
        )
    }

    @Test
    fun `quotes and lists in each other have a limit`() {
        val deep = 10_000
        for (text in listOf(
            "> ".repeat(deep) + "a",
            ">".repeat(deep),
            "- ".repeat(deep) + "a",
            "1. ".repeat(deep) + "a",
            "> - ".repeat(deep) + "a",
            (0..500).joinToString("\n") { "  ".repeat(it) + "- a" },
        )) {
            assertTrue(depth(read(text)) in 0..40)
        }
        assertTrue(depth(read("> ".repeat(deep) + "a")) > 5)
    }

    @Test
    fun `a table with thousands of rows is read`() {
        val table =
            read(
                "| a | b | c |\n|---|---|---|\n" + "| **a** | `b` | c |\n".repeat(5_000),
            ).single() as Block.Table
        assertEquals(5_000, table.rows.size)
    }

    @Test
    fun `short rows don't fill up a table without an end`() {
        val table = "|a".repeat(10_000) + "\n" + "|-".repeat(10_000) + "\n" + "|a\n".repeat(40_000)
        assertTrue(read(table).none { it is Block.Table })
    }

    @Test
    fun `signs without an end are read in time`() {
        for (piece in listOf(
            "[",
            "]",
            "*",
            "_",
            "~",
            "`",
            "<",
            ">",
            "|",
            "\\",
            "&",
            "![",
            "](",
            "[a](",
            "[a](b)",
            "[[a](b)",
            "*a ",
            "a* ",
            "*a_ ",
            "**a *b ",
            "~~a ",
            "*a b~~ ",
            "`a``b",
            "<!--",
            "<a ",
            "<?",
            "a@",
            "a@b.",
            "http://",
            "www.a",
            "a\n",
            "- a\n",
            "# a\n",
            "```\n",
            "%41",
            "a:1",
            "\t",
            "\u0000",
            "\uD83D",
        )) {
            read(filled(piece))
        }
        read("[".repeat(megabyte / 20) + filled("[a](b)", megabyte / 10))
        read("[a](" + filled("%41") + ")")
        read("`" + filled("a/") + "`")
        read("<div>" + filled("<!--"))
    }

    @Test
    fun `code is read in time`() {
        for (language in listOf("swift", "js", "python", "yaml", "sh", "html", "css", "sql", "diff")) {
            for (piece in listOf(
                "'",
                "\"",
                "`",
                "/*",
                "<!--",
                "<",
                "<<a ",
                "a",
                "a ",
                "-a ",
                "-a=",
                "\\",
                "$ ",
                "\n",
                "#",
                "(",
            )) {
                val code = filled(piece, length = 100_000)
                val parts = inTime("$language with $piece") { codeParts(code, language) }
                assertEquals(code, parts.joinToString("") { it.text })
            }
        }
    }
}
