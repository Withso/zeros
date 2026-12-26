package build.zeros.core.markdown

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class UnfinishedTextTest {
    private fun shown(text: String) = blocksOf(text, isBeingWritten = true)

    private fun assertShown(
        text: String,
        asIf: String,
    ) = assertEquals(blocksOf(asIf), shown(text), text)

    private val answer =
        """
        Done. The working rows use `PuzzleGlyph` now, with the **easing of the Mac** and *no* jump.

        ## What changed

        - [ActivityLead.swift](/work/apps/ios/App/ActivityLead.swift:59) picks the **stream** while an agent works
          - only for `isWorking`
        - `apps/ios/App/PuzzleGlyph.swift` has the ~~old~~ new curve
        1. first
        2. second

        ```swift
        PuzzleGlyph(
          seed: id, // "a" **b** [c](d)

          working: true
        )
        ```

        | Check | Status |
        | :--- | ---: |
        | Unit tests | **Passed** |
        | [Lint](https://example.com/lint) | `9s` |

        > It is *calm*, see [the plan](https://example.com/plan_(new)).
        > And more.

        - [x] Read the chat
        - [ ] Draw every frame

        ![A chart](charts/start.png)

        ***

        ### The end

        See <https://example.com> or tell me.
        """.trimIndent()

    private fun wordsOf(blocks: List<Block>): String =
        blocks.joinToString("\n") { block ->
            when (block) {
                is Block.Paragraph -> block.words.joinToString("") { it.text }
                is Block.Heading -> block.words.joinToString("") { it.text }
                is Block.Items -> block.items.joinToString("\n") { wordsOf(it.blocks) }
                is Block.Quote -> wordsOf(block.blocks)
                is Block.Table -> (listOf(block.head) + block.rows).flatten().flatten().joinToString("|") { it.text }
                is Block.Code, is Block.Picture, Block.Line -> ""
            }
        }

    @Test
    fun `no sign shows itself before its meaning is known`() {
        for (end in 0..answer.length) {
            val text = answer.take(end)
            val words =
                wordsOf(
                    shown(text),
                ).replace("Unit tests|Passed", "").replace(Regex("(Check|Status|Lint|9s|\\|)"), "")
            assertFalse(words.any { it in "*`[]|#~<>" }, "\"$words\" after \"${text.takeLast(40)}\"")
        }
    }

    @Test
    fun `only the last block changes while text is added`() {
        var before = emptyList<Block>()
        for (end in 0..answer.length) {
            val now = shown(answer.take(end))
            assertEquals(now, shown(answer.take(end)))
            assertEquals(before.dropLast(1), now.take(maxOf(0, before.size - 1)), answer.take(end).takeLast(40))
            before = now
        }
        assertEquals(blocksOf(answer), before)
    }

    @Test
    fun `words appear letter by letter and are never taken back`() {
        var before = ""
        for (end in 0..answer.length) {
            val now = wordsOf(shown(answer.take(end)))
            assertTrue(now.startsWith(before), "\"$now\" after \"$before\"")
            before = now
        }
        assertShown("The snapshots are made aga", asIf = "The snapshots are made aga")
    }

    @Test
    fun `bold and slanted words are so from their first letter`() {
        assertShown("a **b c", asIf = "a **b c**")
        assertShown("a **b c*", asIf = "a **b c**")
        assertShown("a ***b", asIf = "a ***b***")
        assertShown("a **b *c", asIf = "a **b *c***")
        assertShown("a **b *c*", asIf = "a **b *c***")
        assertShown("a ~~b ", asIf = "a ~~b~~")
        assertShown("a _b_ __c", asIf = "a _b_ __c__")
        assertShown("- **a:** b\n- **c", asIf = "- **a:** b\n- **c**")
        assertShown("## a **b", asIf = "## a **b**")
        assertShown("> **a\n> b", asIf = "> **a\n> b**")
    }

    @Test
    fun `signs without a meaning stay`() {
        for (text in listOf(
            "2 * 3 = 6",
            "about ~5 files",
            "a_b_c",
            "a \\* b",
            "[1] and [2] are",
            "1 < 2",
            "| a |\n| b |",
            "Done!",
        )) {
            assertShown(text, asIf = text)
        }
        assertShown("a **b\n\nc", asIf = "a **b\n\nc")
        assertShown("a **b\n\n", asIf = "a **b")
    }

    @Test
    fun `links, code and pictures wait for their end`() {
        for (end in listOf(
            "[",
            "[b",
            "[b]",
            "[b](",
            "[b](https://example.com/c_(d)",
            "`",
            "`b",
            "``b`",
            "![",
            "![b](c",
            "<ht",
        )) {
            assertShown("a $end", asIf = "a")
        }
        assertShown("a **[b", asIf = "a")
        assertShown("a **b `c", asIf = "a **b**")
        assertShown("- a\n- [ ]", asIf = "- a")
        assertShown("a\n- [", asIf = "a")
        assertShown("[![b](c)", asIf = "")
    }

    @Test
    fun `a line waits until it is clear what it begins`() {
        for (line in listOf(
            "-",
            "- ",
            "--",
            "1",
            "12.",
            "#",
            "###",
            ">",
            "> -",
            "**",
            "|",
            "| b",
            "| b |\n",
            "| b | c |\n| -",
            "```",
            "```kot",
        )) {
            assertShown("a\n\n$line", asIf = "a")
        }
        assertShown("a\n--", asIf = "a")
        assertShown("1\n2\n3", asIf = "1\n2")
        assertShown("1\n2\n3\n", asIf = "1\n2\n3")
    }

    @Test
    fun `code is shown from its first line, without the beginning of its end`() {
        assertShown("```kotlin\n", asIf = "```kotlin\n```")
        assertShown("```kotlin\nval a", asIf = "```kotlin\nval a\n```")
        assertShown("```kotlin\nval a\n``", asIf = "```kotlin\nval a\n```")
        assertShown("```kotlin\nval a\n```", asIf = "```kotlin\nval a\n```")
        assertShown("- ```\n  val a = **b", asIf = "- ```\n  val a = **b\n  ```")
    }

    @Test
    fun `a row of a table is shown when it is whole`() {
        val table = "| a | b |\n|---|---|\n"
        assertShown(table, asIf = table)
        assertShown("$table| c | **d", asIf = table)
        assertShown("$table| c | d |", asIf = table)
        assertShown("$table| c | d |\n", asIf = "$table| c | d |")
        assertEquals(1, (blocksOf("$table| c").single() as Block.Table).rows.size)
    }
}
