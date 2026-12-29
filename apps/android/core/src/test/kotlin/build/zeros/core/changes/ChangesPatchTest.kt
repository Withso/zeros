package build.zeros.core.changes

import build.zeros.core.changes.FileRow.Gap
import build.zeros.core.changes.FileRow.Line
import build.zeros.core.changes.FileRow.NoLineEnd
import build.zeros.core.changes.LineKind.Added
import build.zeros.core.changes.LineKind.Removed
import build.zeros.core.changes.LineKind.Same
import kotlinx.coroutines.test.runTest
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ChangesPatchTest {
    @Test
    fun `lines have their numbers and the parts a gap between them`() {
        val rows =
            rows(
                "diff --git a/a.kt b/a.kt",
                "index 111..222 100644",
                "--- a/a.kt",
                "+++ b/a.kt",
                "@@ -48,3 +48,4 @@ struct A",
                " same",
                "-old",
                "+new",
                "+more",
                " end",
                "@@ -88 +89 @@",
                "-x",
                "+y",
                "",
            )

        assertEquals(
            listOf(
                Line(Same, 48, "same"),
                Line(Removed, 49, "old"),
                Line(Added, 49, "new"),
                Line(Added, 50, "more"),
                Line(Same, 51, "end"),
                Gap(37),
                Line(Removed, 88, "x"),
                Line(Added, 89, "y"),
            ),
            rows,
        )
    }

    @Test
    fun `lines that look like the head of a file stay lines`() {
        val rows = rows("--- a/a.sql", "+++ b/a.sql", "@@ -1,2 +1,2 @@", "--- old", "+++ new", " @@ -1 +1 @@", "")

        assertEquals(listOf(Line(Removed, 1, "-- old"), Line(Added, 1, "++ new"), Line(Same, 2, "@@ -1 +1 @@")), rows)
    }

    @Test
    fun `a file that is new or gone has only one kind of lines`() {
        assertEquals(
            listOf(Line(Added, 1, "a"), Line(Added, 2, "")),
            rows("new file mode 100644", "--- /dev/null", "+++ b/a", "@@ -0,0 +1,2 @@", "+a", "+", ""),
        )
        assertEquals(
            listOf(Line(Removed, 1, "a"), Line(Removed, 2, "b")),
            rows("deleted file mode 100644", "--- a/a", "+++ /dev/null", "@@ -1,2 +0,0 @@", "-a", "-b", ""),
        )
    }

    @Test
    fun `a missing end of the last line is told`() {
        assertEquals(
            listOf(Line(Removed, 1, "a"), NoLineEnd, Line(Added, 1, "a")),
            rows("@@ -1 +1 @@", "-a", "\\ No newline at end of file", "+a", ""),
        )
    }

    @Test
    fun `ends of lines from Windows and tabs are drawn as they look`() {
        assertEquals(
            listOf(Line(Same, 1, "a"), Line(Added, 2, "    b   c"), Line(Same, 3, "")),
            rows("@@ -1,2 +1,3 @@", " a\r", "+\tb\tc\r", " \r", ""),
        )
        assertEquals(listOf(Line(Added, 1, "a b"), Line(Added, 2, "c d")), wholeFile("a\u0000b\nc\u2028d").rows)
    }

    @Test
    fun `an empty line that lost its space is still a line`() {
        assertEquals(
            listOf(Line(Same, 1, "a"), Line(Same, 2, ""), Line(Added, 3, "b")),
            rows("@@ -1,2 +1,3 @@", " a", "", "+b", ""),
        )
    }

    @Test
    fun `a patch without lines has no content`() {
        assertNull(patchContent(""))
        assertNull(patchContent("diff --git a/a b/b\nsimilarity index 100%\nrename from a\nrename to b\n"))
        assertNull(patchContent("diff --git a/a b/a\nold mode 100644\nnew mode 100755\n"))
        assertEquals(FileContent.Binary, patchContent("diff --git a/a b/a\nBinary files a/a and b/a differ\n"))
        assertEquals(FileContent.Binary, patchContent("diff --git a/a b/a\nGIT binary patch\nliteral 3\n"))
    }

    @Test
    fun `a part without a readable head is left out`() {
        assertEquals(listOf(Line(Added, 5, "a")), rows("@@ what @@", "+lost", "@@ -4,0 +5 @@", "+a", ""))
    }

    @Test
    fun `a huge file is cut and says so`() {
        val short = wholeFile("a\n".repeat(FileRows.MAX_ROWS))
        assertEquals(FileRows.MAX_ROWS, short.rows.size)
        assertFalse(short.isCut)

        val long = wholeFile("a\n".repeat(FileRows.MAX_ROWS + 1))
        assertEquals(FileRows.MAX_ROWS, long.rows.size)
        assertTrue(long.isCut)

        val count = FileRows.MAX_ROWS + 1
        val patch = assertIs<FileContent.Lines>(patchContent("@@ -0,0 +1,$count @@\n" + "+a\n".repeat(count)))
        assertEquals(FileRows.MAX_ROWS, patch.rows.size)
        assertTrue(patch.isCut)
    }

    @Test
    fun `an endless line is cut`() {
        val lines = wholeFile("x".repeat(500_000))

        val text = assertIs<Line>(lines.rows.single()).text
        assertEquals(FileRows.MAX_COLUMNS + 1, text.length)
        assertTrue(text.endsWith("x…"))
        assertEquals(FileRows.MAX_COLUMNS + 1, lines.columns)
        assertFalse(lines.isCut)
    }

    @Test
    fun `a line is never cut through one letter`() {
        val text = "x".repeat(FileRows.MAX_COLUMNS - 1) + "\uD83D\uDE00\uD83D\uDE00"

        assertEquals("x".repeat(FileRows.MAX_COLUMNS - 1) + "…", (wholeFile(text).rows.single() as Line).text)
    }

    @Test
    fun `the longest line decides how wide the page is`() {
        assertEquals(4, wholeFile("ab\nabcd\nabc").columns)
        assertEquals(4, wholeFile("日本").columns, "letters without a place in the typeface are wider")
        assertEquals(0, wholeFile("").columns)
        assertEquals(emptyList(), wholeFile("").rows)
    }

    @Test
    fun `one file is asked for with its old name`() =
        runTest {
            val phone = ChangesPhone(this)
            phone.answer("git.diff b.kt", ChangesPhone.patch("@@ -1 +1 @@", "-a", "+b"))
            val file = ChangesPhone.file("b.kt", FileChange.Renamed).copy(oldPath = "a.kt")

            val content = phone.git().content(file, Comparison.WholeBranch, "main", turn = null)

            assertEquals(2, assertIs<FileContent.Lines>(content).rows.size)
            val fields = phone.fields.single()
            assertEquals("b.kt" to "a.kt", fields.text("filePath") to fields.text("oldFilePath"))
            assertEquals("true", fields.text("rawPatch"))
            assertEquals("true", fields.text("patchOnly"), "else every line comes twice, and half as many fit")
            assertEquals("worktree-vs-base" to "main", fields.text("mode") to fields.text("base"))
        }

    @Test
    fun `one file of a turn is asked for in the session`() =
        runTest {
            val phone = ChangesPhone(this)
            phone.answer("turns.diff b.kt", ChangesPhone.patch("@@ -1 +1 @@", "-a", "+b"))
            val turn = TurnChanges("chat", "message", ChangedFiles(emptyList()))

            phone.git().content(ChangesPhone.file("b.kt"), Comparison.ThisTurn, "main", turn)

            assertEquals("chat" to "message", phone.fields.single().let { it.text("chatId") to it.text("turnId") })
        }

    @Test
    fun `a new file is read and all its lines are new`() =
        runTest {
            val phone = ChangesPhone(this)
            phone.answer("file.read a.kt", """{"kind":"text","content":"one\ntwo\n"}""")

            val content =
                phone.git().content(
                    ChangesPhone.file("a.kt", FileChange.Untracked),
                    Comparison.NotSaved,
                    "main",
                    null,
                )

            assertEquals(
                listOf<FileRow>(Line(Added, 1, "one"), Line(Added, 2, "two")),
                assertIs<FileContent.Lines>(content).rows,
            )
        }

    @Test
    fun `files without lines say why`() =
        runTest {
            val phone = ChangesPhone(this)
            val moved = ChangesPhone.file("b.kt", FileChange.Renamed).copy(oldPath = "a.kt")
            phone.answer("git.diff b.kt", """{"files":[],"patch":""}""")
            phone.answer("git.diff mode.sh", """{"files":[]}""")
            phone.refuse("git.diff big.json", "GIT_OUTPUT_TOO_LARGE")

            suspend fun content(file: ChangedFile) = phone.git().content(file, Comparison.NotSaved, "main", null)
            assertEquals(FileContent.SameText("a.kt"), content(moved))
            assertEquals(FileContent.SameText(null), content(ChangesPhone.file("mode.sh")))
            assertEquals(FileContent.TooLarge(null), content(ChangesPhone.file("big.json")))
        }

    @Test
    fun `a file that Git does not know is a text or says why not`() =
        runTest {
            val phone = ChangesPhone(this)
            val drawing = Base64.getEncoder().encodeToString("<svg/>".encodeToByteArray())
            phone.answer("file.read a.svg", """{"kind":"image","dataUrl":"data:image/svg+xml;base64,$drawing"}""")
            phone.answer("file.read a.png", """{"kind":"image","dataUrl":"data:image/png;base64,AAAA"}""")
            phone.answer("file.read a.bin", """{"kind":"binary","bytes":12}""")
            phone.answer("file.read a.log", """{"kind":"too-large","bytes":9000000}""")
            phone.answer("file.read gone", """{"kind":"error","error":"file no longer exists on disk"}""")
            phone.answer("file.read secret", """{"kind":"error","error":"path is outside of the workspace"}""")
            phone.answer("file.read later", """{"kind":"hologram"}""")

            suspend fun text(path: String): FileContent {
                val file = ChangesPhone.file(path, FileChange.Untracked)
                return phone.git().content(file, Comparison.NotSaved, "main", null)
            }
            assertEquals(listOf<FileRow>(Line(Added, 1, "<svg/>")), assertIs<FileContent.Lines>(text("a.svg")).rows)
            assertEquals(FileContent.Binary, text("a.png"))
            assertEquals(FileContent.Binary, text("a.bin"))
            assertEquals(FileContent.TooLarge(9_000_000), text("a.log"))
            assertEquals(FileContent.Gone, text("gone"))
            assertEquals(FileContent.Refused, text("secret"))
            assertEquals(FileContent.Binary, text("later"))
        }

    private fun rows(vararg lines: String): List<FileRow> =
        assertIs<FileContent.Lines>(patchContent(lines.joinToString("\n"))).rows
}
