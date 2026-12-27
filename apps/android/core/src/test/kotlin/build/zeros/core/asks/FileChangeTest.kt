package build.zeros.core.asks

import build.zeros.core.asks.FileChange.Kind
import build.zeros.core.asks.FileChange.Line
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class FileChangeTest {
    /** The lines in short: a mark, the number and the text. */
    private fun List<Line>.short(): List<String> =
        map {
            val mark =
                when (it.kind) {
                    Line.Kind.Same -> " "
                    Line.Kind.Added -> "+"
                    Line.Kind.Removed -> "-"
                    Line.Kind.Gap -> "~"
                }
            mark + it.number?.let { number -> "$number:" }.orEmpty() + it.text
        }

    private fun claude(input: String) = FileChange.ofClaude(json(input))

    private fun codex(change: String) = FileChange.ofCodex(json(change))

    @Test
    fun `what one edit of Claude changes`() {
        val edit = claude("""{"file_path":"a.ts","old_string":"a\nb\nc\nd\n","new_string":"a\nB\nc\ne\nd\n"}""")
        assertEquals(Kind.Edit, edit?.kind)
        assertEquals(listOf(" a", "-b", "+B", " c", "+e", " d"), edit?.lines?.short())
        assertEquals(2 to 1, edit?.added to edit?.removed)
    }

    @Test
    fun `several edits stand apart, and one everywhere has no count`() {
        val input =
            """{"file_path":"a.ts","edits":[{"old_string":"a","new_string":"b"},{"old_string":"c","new_string":""}]}"""
        val edits = claude(input)
        assertEquals(listOf("-a", "+b", "~", "-c"), edits?.lines?.short())
        assertEquals(1 to 2, edits?.added to edits?.removed)
        val everywhere = claude(input.replace(""""new_string":"b"""", """"new_string":"b","replace_all":true"""))
        assertEquals(edits?.lines, everywhere?.lines)
        assertTrue(everywhere?.isPartly == true)
        assertNull(everywhere.added)
        assertNull(everywhere.removed)
    }

    @Test
    fun `a whole file, a cell, and one without its lines`() {
        val write = claude("""{"file_path":"b.ts","content":"one\ntwo\n"}""")
        assertEquals(Kind.Write, write?.kind)
        assertEquals(listOf("+1:one", "+2:two"), write?.lines?.short())
        assertEquals(0, claude("""{"file_path":"b.ts","content":""}""")?.added)

        val cell = claude("""{"notebook_path":"n.ipynb","new_source":"x = 1","cell_id":"c1"}""")
        assertEquals(listOf("+x = 1"), cell?.lines?.short())
        assertNull(cell?.added, "nobody sent what the cell said before")
        assertEquals(1, claude("""{"notebook_path":"n.ipynb","new_source":"x","edit_mode":"insert"}""")?.added)
        assertNull(claude("""{"notebook_path":"n.ipynb","new_source":"","edit_mode":"delete"}""")?.lines)

        assertNull(claude("""{"file_path":"a.ts","old_string":"a"}""")?.lines)
        assertNull(claude("""{"old_string":"a","new_string":"b"}"""))
    }

    @Test
    fun `every kind of change in a Codex patch`() {
        val update =
            codex(
                """{"path":"a.ts","kind":{"type":"update"},"diff":"@@ -3,3 +3,4 @@ fun\n one\n-two\n+2\n+2b\n three\n"}""",
            )
        assertEquals(listOf(" 3:one", "-4:two", "+4:2", "+5:2b", " 6:three"), update?.lines?.short())
        assertEquals(2 to 1, update?.added to update?.removed)
        val add = codex("""{"path":"b.ts","kind":{"type":"add"},"diff":"one\ntwo\n"}""")
        assertEquals(Kind.Add to 2, add?.kind to add?.added)
        val delete = codex("""{"path":"c.ts","kind":{"type":"delete"},"diff":"-- one\n"}""")
        assertEquals(Kind.Delete to 1, delete?.kind to delete?.removed)
        val move = codex("""{"path":"d.ts","kind":{"type":"update","move_path":"e.ts"},"diff":""}""")
        assertEquals("e.ts" to "d.ts", move?.path to move?.movedFrom)
        assertNull(move?.lines)
        val new = codex("""{"path":"f.ts","kind":{"type":"link"},"diff":"to g.ts"}""")
        assertEquals(Kind.Unknown to null, new?.kind to new?.lines)
        assertNull(codex("""{"kind":{"type":"add"},"diff":"a"}"""))
    }

    @Test
    fun `a line of a patch isn't taken for its head`() {
        val patch =
            listOf(
                "--- a/q.sql",
                "+++ b/q.sql",
                "@@ -1,2 +1,2 @@",
                "--- old",
                "+++ new",
                " end",
                "\\ No newline at end of file",
                "diff --git a/z b/z",
                "@@ -10 +10,0 @@",
                "-gone",
            ).joinToString("\n")
        val lines = FileChange.patch(patch)?.short()
        assertEquals(listOf("-1:-- old", "+1:++ new", " 2:end", "~", "-10:gone"), lines)
    }

    @Test
    fun `a patch without numbers still shows its lines`() {
        assertEquals(listOf("-a", "+b", " "), FileChange.patch("@@\n-a\n+b\n\n")?.short())
        assertNull(FileChange.patch("no patch at all"))
        assertNull(FileChange.patch(""))
    }

    @Test
    fun `the order of what both have is kept`() {
        val random = java.util.Random(7)
        repeat(300) {
            val texts = List(2) { List(random.nextInt(12)) { "abc"[random.nextInt(3)].toString() } }
            val (old, new) = texts
            val lines = FileChange.lines(old.joinToString("") { "$it\n" }, new.joinToString("") { "$it\n" })
            assertEquals(old, lines.filter { it.kind != Line.Kind.Added }.map { it.text })
            assertEquals(new, lines.filter { it.kind != Line.Kind.Removed }.map { it.text })
        }
    }

    @Test
    fun `a huge change costs little and stays whole`() {
        val old = (0 until 40_000).joinToString("\n") { "old $it" }
        val new = (0 until 40_000).joinToString("\n") { "new $it" }
        val lines = FileChange.lines("same\n$old\nend", "same\n$new\nend")
        assertEquals(80_002, lines.size)
        assertEquals(Line.Kind.Same, lines.first().kind)
        assertEquals(Line.Kind.Same, lines.last().kind)
        assertEquals(40_000, lines.count { it.kind == Line.Kind.Added })
    }
}
