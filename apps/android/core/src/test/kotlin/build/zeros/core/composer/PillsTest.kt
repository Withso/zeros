package build.zeros.core.composer

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertNull

class PillsTest {
    private val file = Pill.File("desktop/run-stream.tsx")
    private val skill = Pill.Skill("zeros-ui", "Zeros UI", ".claude/skills/zeros-ui/SKILL.md")

    /** Words with a `|` at the cursor, or one at each end of what is selected. */
    private fun edited(
        text: String,
        pills: Map<Char, Pill> = emptyMap(),
    ): EditedWords {
        val start = text.indexOf('|')
        val end = text.lastIndexOf('|').let { if (it == start) it else it - 1 }
        return EditedWords(Words(text.replace("|", ""), pills), start, end)
    }

    @Test
    fun `a pill takes the place of what was typed, with a space behind it`() {
        val typed = edited("change @run-|")
        val picked = EditedWords(typed.words, 7, 12).insert(file)

        assertEquals("change \uE000 ", picked.words.text)
        assertEquals(file, picked.words.pillAt(7))
        assertEquals(9 to 9, picked.start to picked.end)
    }

    @Test
    fun `in the middle of a sentence there is no second space`() {
        val picked = edited("why does || fail").insert(file)

        assertEquals("why does \uE000 fail", picked.words.text)
        assertEquals(10 + 1, picked.start)
    }

    @Test
    fun `each new pill gets a mark of its own, even after one was deleted`() {
        val first = edited("|").insert(file)
        val emptied = EditedWords(first.words.copy(text = ""), 0)
        val second = emptied.insert(skill)

        assertNotEquals(first.words.text.first(), second.words.text.first())
        // Undo brings the first text back, and its pill is still known.
        assertEquals(file, second.words.copy(text = first.words.text).pillAt(0))
    }

    @Test
    fun `only the agent gets paths quoted as code`() {
        val words =
            Words(
                "\uE000 change \uE001 and all of \uE002 as in \uE003, then run \uE004",
                mapOf(
                    '\uE000' to skill,
                    '\uE001' to file,
                    '\uE002' to Pill.Folder("desktop/loading"),
                    '\uE003' to
                        Pill.PullRequest(1598, "Loader for working rows", "https://github.com/withso/zeros/pull/1598"),
                    '\uE004' to Pill.Command("review"),
                ),
            )

        assertEquals(
            "/zeros-ui change `desktop/run-stream.tsx` and all of `desktop/loading/` as in #1598, then run /review",
            words.written,
        )
        assertEquals(
            "/zeros-ui change desktop/run-stream.tsx and all of desktop/loading/ as in #1598, then run /review",
            words.plain,
        )
        assertEquals(
            listOf("Zeros UI", "run-stream.tsx", "loading/", "#1598", "/review"),
            words.pills.values.map { it.label },
        )
    }

    @Test
    fun `the menu of a pill copies where it is`() {
        val pull = Pill.PullRequest(1598, "Loader for working rows", "https://github.com/withso/zeros/pull/1598")

        assertEquals(
            listOf("desktop/run-stream.tsx", "docs/", null, skill.path, pull.url),
            listOf(file, Pill.Folder("docs"), Pill.Command("review"), skill, pull).map { it.place },
        )
    }

    @Test
    fun `the file of a skill is called like its folder`() {
        assertEquals("zeros-ui", Pill.File(".claude/skills/zeros-ui/SKILL.md").label)
        assertEquals("SKILL.md", Pill.File("SKILL.md").label)
    }

    @Test
    fun `the first delete selects a pill and the second takes it away`() {
        val pills = mapOf('\uE000' to file)

        assertEquals(7, edited("change \uE000|", pills).pillToSelect)
        // Selected, so the field deletes it like any other selection.
        assertNull(edited("change |\uE000|", pills).pillToSelect)
        assertNull(edited("change \uE000 |", pills).pillToSelect)
        assertNull(edited("|\uE000", pills).pillToSelect)
    }

    @Test
    fun `text of another app can't bring a pill`() {
        val pasted = edited("|", mapOf('\uE000' to file)).insert("an icon \uE000 here")

        assertEquals("an icon  here", pasted.words.text)
        assertEquals(8 + 5, pasted.start)
    }

    @Test
    fun `copied words bring their pills into another chat of the same repository`() {
        val source = Words("as in \uE000 for \uE001", mapOf('\uE000' to file, '\uE001' to skill))
        val copied = CopiedWords("withso/zeros", source.part(6, 7)).encoded()
        val target = edited("look |", mapOf('\uE000' to skill))

        val pasted = target.insert(checkNotNull(CopiedWords.decoded(copied)).at("withso/zeros"))

        assertEquals("look \uE001", pasted.words.text)
        assertEquals(file, pasted.words.pillAt(5))
        assertEquals(skill, pasted.words.pills['\uE000'])
    }

    @Test
    fun `in another repository the names are plain words`() {
        val copied = CopiedWords("withso/zeros", Words("as in \uE000", mapOf('\uE000' to file)))

        assertEquals(Words("as in desktop/run-stream.tsx"), copied.at("withso/other"))
    }

    @Test
    fun `anything else on the clipboard is not taken for copied words`() {
        listOf(
            "",
            "hello",
            "{}",
            "[1]",
            """{"version":2,"home":"withso/zeros","words":{"text":"a"}}""",
            """{"version":1,"home":"withso/zeros","words":{"text":"a","pills":{"a":{"type":"command","name":"x"}}}}""",
            """{"version":1,"home":"withso/zeros","words":{"text":"${"a".repeat(2_000_000)}"}}""",
        ).forEach { assertNull(CopiedWords.decoded(it), it.take(80)) }
    }

    @Test
    fun `a mark that names no pill never becomes one`() {
        val copied = CopiedWords("withso/zeros", Words("a \uE000 b"))

        assertEquals("a  b", edited("|", mapOf('\uE000' to file)).insert(copied.at("withso/zeros")).words.text)
        assertEquals("a  b", copied.words.written)
    }

    @Test
    fun `a long name is cut in the middle`() {
        val name = "ActivityLeadSnapshotTests.swift"

        assertEquals(name, name.cutInTheMiddle { true })
        assertEquals("ActivityLeadSna…Tests.swift", name.cutInTheMiddle { it.length <= 27 })
        assertEquals("…", name.cutInTheMiddle { false })
        // A sign of two characters is never cut in half.
        assertEquals("a…b", "a\uD83D\uDE00\uD83D\uDE00\uD83D\uDE00b".cutInTheMiddle { it.length <= 4 })
    }
}
