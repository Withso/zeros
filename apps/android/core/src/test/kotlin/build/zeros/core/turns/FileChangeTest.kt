package build.zeros.core.turns

import build.zeros.core.changes.FileRow
import build.zeros.core.changes.content
import build.zeros.core.turns.ChangedLine.Kind.Added
import build.zeros.core.turns.ChangedLine.Kind.Gap
import build.zeros.core.turns.ChangedLine.Kind.Removed
import build.zeros.core.turns.ChangedLine.Kind.Same
import build.zeros.core.turns.SavedRows.call
import build.zeros.core.turns.SavedRows.step
import build.zeros.core.turns.Step.Kind
import build.zeros.core.turns.Step.Result.Lines
import build.zeros.core.turns.Step.State
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The payloads have the form of `tool-edit.test.ts` on the Mac and of the tests of the adapters. */
class FileChangeTest {
    private fun Step.change(): Box.Change = assertIs<Box.Change>(boxes.single())

    @Test
    fun `opening a change keeps the lines and columns outside its preview`() {
        val last = "x".repeat(2300) + "end"
        val lines = List(2001) { ChangedLine(it + 1, if (it == 2000) last else "line", Added) }
        val change = FileChange("file", Kind.Edit, lines)
        val box = requireNotNull(change.box)
        assertEquals(Gap, box.lines.last().kind)
        val shown = box.content()
        assertEquals(last, assertIs<FileRow.Line>(shown.rows.last()).text)
        assertEquals(2001, shown.rows.size)
        assertEquals(false, shown.isCut)
    }

    @Test
    fun `an already recorded edit is not cut a second time at the workspace read limit`() {
        val last = "x".repeat(10001)
        val lines = List(20001) { ChangedLine(it + 1, if (it == 20000) last else "a", Added) }
        val content = requireNotNull(FileChange("path", Kind.Edit, lines).box).content()
        assertEquals(lines.size, content.rows.size)
        assertEquals(last, assertIs<FileRow.Line>(content.rows.last()).text)
        assertEquals(false, content.isCut)
    }

    @Test
    fun `a partial patch keeps reported totals and marks the end`() {
        val edit =
            step(
                "edit",
                "Editing foo.ts",
                """
            {"rawInput":{"path":"foo.ts"},
            "rawOutput":{"value":{"linesAdded":55,"linesRemoved":2,
            "diffString":"@@ -1,2 +1,55 @@\n-old\n+new"}}}
            """,
            )
        assertEquals(Lines(55, 2), edit.result)
        assertTrue(edit.change().content().isCut)
    }

    private fun gap() = ChangedLine(null, "", Gap)

    @Test
    fun `Claude's change has the real numbers of the file`() {
        val step =
            step(
                "edit",
                "Editing /repo/ios/PuzzleGlyph.swift",
                """
                {"mergeKey":"edit:/repo/ios/PuzzleGlyph.swift",
                "rawInput":{"file_path":"/repo/ios/PuzzleGlyph.swift","old_string":"old","new_string":"new"},
                "rawOutput":{"structuredPatch":[{"oldStart":118,"oldLines":4,"newStart":118,"newLines":4,"lines":[
                " let beat = 95.0"," let slide = 140.0","-let curve = Curve.easeInOut",
                "+let curve = Curve(0.55, 0, 0.25, 1)"," let round = 1520.0","\\ No newline at end of file"]}]}}
                """,
            )

        assertEquals(Kind.Edit to "PuzzleGlyph.swift", step.kind to step.subject)
        assertEquals(Lines(added = 1, removed = 1), step.result)
        assertEquals(
            Box.Change(
                "/repo/ios/PuzzleGlyph.swift",
                listOf(
                    ChangedLine(118, "let beat = 95.0"),
                    ChangedLine(119, "let slide = 140.0"),
                    ChangedLine(120, "let curve = Curve.easeInOut", Removed),
                    ChangedLine(120, "let curve = Curve(0.55, 0, 0.25, 1)", Added),
                    ChangedLine(121, "let round = 1520.0"),
                ),
            ),
            step.change(),
        )
    }

    @Test
    fun `a change without a place in the file has no numbers`() {
        val step =
            step(
                "edit",
                "Editing /a.ts",
                """
                {"rawInput":{"file_path":"/a.ts","old_string":"a\nb\nc\nd\ne\nf",
                "new_string":"a\nb\nc\nd\nE\nf"}}
                """,
            )

        assertEquals(
            listOf(
                ChangedLine(null, "b"),
                ChangedLine(null, "c"),
                ChangedLine(null, "d"),
                ChangedLine(null, "e", Removed),
                ChangedLine(null, "E", Added),
                ChangedLine(null, "f"),
            ),
            step.change().lines,
        )
    }

    @Test
    fun `several changes of one call have a gap in between`() {
        val step =
            step(
                "edit",
                "Editing /a.ts",
                """
                {"rawInput":{"file_path":"/a.ts","edits":[{"old_string":"a","new_string":"b"},
                {"oldString":"c","newString":"d\ne"},{"broken":true}]}}
                """,
            )

        assertEquals(listOf(Removed, Added, Gap, Removed, Added, Added), step.change().lines.map { it.kind })
        assertEquals(Lines(added = 3, removed = 2), step.result)
    }

    @Test
    fun `a new file is written`() {
        val claude =
            step(
                "edit",
                "Editing /repo/Easing.swift",
                """{"rawInput":{"file_path":"/repo/Easing.swift","content":"import SwiftUI\n\nenum Easing {}\n"}}""",
            )
        val codex =
            step(
                "edit",
                "Editing Easing.swift",
                """
                {"rawInput":{"changes":[{"path":"Easing.swift","kind":{"type":"add"},
                "diff":"import SwiftUI\n\nenum Easing {}\n"}]},"rawOutput":{"status":"completed"}}
                """,
            )
        val cursor =
            step(
                "edit",
                "Writing Easing.swift",
                """{"rawInput":{"path":"Easing.swift","fileText":"import SwiftUI\n\nenum Easing {}\n"}}""",
            )

        for (step in listOf(claude, codex, cursor)) {
            assertEquals(Kind.Write to "Easing.swift", step.kind to step.subject)
            assertEquals(Lines(added = 3, removed = 0), step.result)
            assertEquals(
                listOf(
                    ChangedLine(1, "import SwiftUI", Added),
                    ChangedLine(2, "", Added),
                    ChangedLine(3, "enum Easing {}", Added),
                ),
                step.change().lines,
            )
        }
    }

    @Test
    fun `Codex names the places in its patch`() {
        val patch =
            "@@ -7,3 +7,4 @@\n line1\n-old\n+new1\n+new2\n line3\n@@ -40 +41 @@ fun next()\n--- note\n+++ note\n"

        val step =
            step(
                "edit",
                "Editing src/a.kt",
                """{"rawInput":{"changes":[{"path":"src/a.kt","kind":{"type":"update"},"diff":${JsonPrimitive(
                    patch,
                )}}]}}""",
            )

        assertEquals(
            listOf(
                ChangedLine(7, "line1"),
                ChangedLine(8, "old", Removed),
                ChangedLine(8, "new1", Added),
                ChangedLine(9, "new2", Added),
                ChangedLine(10, "line3"),
                gap(),
                // Only the counts in the head tell that these are lines and not the head of a file.
                ChangedLine(40, "-- note", Removed),
                ChangedLine(41, "++ note", Added),
            ),
            step.change().lines,
        )
        assertEquals(Lines(added = 3, removed = 2), step.result)
    }

    @Test
    fun `a patch without numbers still shows its lines`() {
        val patch = "*** Update File: a.kt\n@@ fun next()\n a\n-b\n+c\n"

        val step = step("edit", "Editing a.kt", """{"rawInput":{"path":"a.kt","patch":${JsonPrimitive(patch)}}}""")

        assertEquals(
            listOf(ChangedLine(null, "a"), ChangedLine(null, "b", Removed), ChangedLine(null, "c", Added)),
            step.change().lines,
        )
    }

    @Test
    fun `Cursor's change comes with the answer`() {
        val step =
            step(
                "edit",
                "Editing foo.ts",
                """
                {"rawInput":{"path":"/repo/foo.ts"},
                "rawOutput":{"status":"success","value":{"linesAdded":2,"linesRemoved":1,
                "diffString":"--- a/foo.ts\n+++ b/foo.ts\n@@ -1,2 +1,3 @@\n line1\n-old\n+new1\n+new2"}}}
                """,
            )
        val counted =
            step(
                "edit",
                "Editing foo.ts",
                """
                {"rawInput":{"path":"foo.ts"},
                "rawOutput":{"status":"success","value":{"linesAdded":2,"linesRemoved":1}}}
                """,
            )

        assertEquals(Lines(added = 2, removed = 1), step.result)
        assertEquals(listOf(1, 2, 2, 3), step.change().lines.map { it.number })
        // Without the lines, the count is all that is known.
        assertEquals(Lines(added = 2, removed = 1), counted.result)
        assertTrue(counted.boxes.isEmpty())
    }

    @Test
    fun `a file that is gone or has a new name is told apart`() {
        fun step(change: String) = step("edit", "Editing a.kt", """{"rawInput":{"changes":[$change]}}""")

        val gone = step("""{"path":"src/Old.kt","kind":{"type":"delete"},"diff":"a\nb\n"}""")
        val moved = step("""{"path":"src/Old.kt","kind":{"type":"update","move_path":"src/New.kt"},"diff":""}""")
        val both =
            step(
                """
                {"path":"src/Old.kt","kind":{"type":"update","move_path":"src/New.kt"},
                "diff":"@@ -1 +1 @@\n-a\n+b\n"}
                """,
            )

        assertEquals(Triple(Kind.Delete, "Old.kt", Lines(0, 2)), Triple(gone.kind, gone.subject, gone.result))
        assertEquals(Triple(Kind.Move, "New.kt", null), Triple(moved.kind, moved.subject, moved.result))
        assertEquals(Triple(Kind.Edit, "New.kt", Lines(1, 1)), Triple(both.kind, both.subject, both.result))
    }

    @Test
    fun `several files of one call can be one step or one for each`() {
        val call =
            call(
                "edit",
                "Editing 2 files",
                """
                {"rawInput":{"changes":[{"path":"src/app.ts","kind":{"type":"update"},"diff":"@@ -1 +1 @@\n-a\n+b\n"},
                {"path":"src/lib.ts","kind":{"type":"add"},"diff":"c\n"}]}}
                """,
            )

        val all = call.toStep(isTurnRunning = true)
        val each = call.toSteps(isTurnRunning = true)

        assertEquals("Edited 2 files" to Lines(added = 2, removed = 1), all?.title to all?.result)
        assertEquals(listOf("src/app.ts", "src/lib.ts"), all?.boxes?.map { assertIs<Box.Change>(it).path })
        assertEquals(listOf(Kind.Edit to "app.ts", Kind.Write to "lib.ts"), each.map { it.kind to it.subject })
        assertEquals(listOf<Step.Result?>(Lines(1, 1), Lines(1, 0)), each.map { it.result })
        assertEquals(2, each.map { it.id }.toSet().size)
    }

    @Test
    fun `any other call is one step`() {
        val call = call("read", "Read", """{"rawInput":{"file_path":"a.kt"}}""")

        assertEquals(listOf(call.toStep(true)), call.toSteps(true))
        assertEquals(emptyList(), call("subagent", "Agent").toSteps(true))
    }

    @Test
    fun `a change that is not over counts nothing yet`() {
        val fields = """{"rawInput":{"file_path":"/a.ts","old_string":"a","new_string":"b"}}"""

        val running = step("edit", "Editing /a.ts", fields, status = "in_progress")

        assertNull(running.result)
        assertEquals(2, running.change().lines.size)
    }

    @Test
    fun `a change that failed shows only why`() {
        val step =
            step(
                "edit",
                "Editing /a.ts",
                """
                {"rawInput":{"file_path":"/a.ts","old_string":"a","new_string":"b"},
                "rawOutput":"String to replace not found",
                "content":[{"type":"content","content":{"type":"text","text":"String to replace not found"}}]}
                """,
                status = "failed",
            )

        assertEquals(State.Failed to null, step.state to step.result)
        assertEquals(listOf<Box>(Box.Error("String to replace not found")), step.boxes)
    }

    @Test
    fun `lines far from a change are left out`() {
        val before = (1..40).joinToString("\n") { "line $it" }
        val after = before.replace("line 10\n", "ten\n").replace("line 30\n", "")
        val content = """[{"type":"diff","path":"a.kt","oldText":${JsonPrimitive(
            before,
        )},"newText":${JsonPrimitive(after)}}]"""

        val lines = step("edit", "Editing a.kt", """{"content":$content}""").change().lines

        assertEquals("line 7", lines.first().text)
        assertEquals("line 33", lines.last().text)
        assertEquals(listOf(8), lines.indices.filter { lines[it].kind == Gap })
        assertEquals(8 + 1 + 7, lines.size)
    }

    @Test
    fun `a huge file is cut but counted in full`() {
        val text = (1..5_000).joinToString("\n") { "line $it" } + "\n" + "x".repeat(5_000)

        val step = step("edit", "Editing a.kt", """{"rawInput":{"path":"a.kt","content":${JsonPrimitive(text)}}}""")

        assertEquals(Lines(added = 5_001, removed = 0), step.result)
        assertEquals(2_001, step.change().lines.size)
        assertEquals(gap(), step.change().lines.last())

        val wide = step("edit", "Editing a.kt", """{"rawInput":{"path":"a.kt","content":"${"x".repeat(5_000)}"}}""")
        assertEquals(
            "x".repeat(2_000) + "…",
            wide
                .change()
                .lines
                .single()
                .text,
        )
    }

    @Test
    fun `changes of one file become one step`() {
        fun edit(
            id: String,
            old: String,
            new: String,
            status: String = "completed",
        ) = call(
            "edit",
            "Editing /a.ts",
            """{"mergeKey":"edit:/a.ts","rawInput":{"file_path":"/a.ts","old_string":"$old","new_string":"$new"}}""",
            status,
            callId = id,
        )
        val calls = listOf(edit("1", "a", "b"), edit("2", "c", "d\\ne"), edit("3", "f", "g", "in_progress"))
        assertEquals(1, calls.map { it.mergeKey }.toSet().size)

        val one = calls.mapNotNull { it.toStep(isTurnRunning = true) }.asOneChange()

        assertEquals("tool-1", one.id)
        assertEquals(State.Running to null, one.state to one.endedAt)
        assertEquals(Lines(added = 3, removed = 2), one.result)
        assertEquals(
            listOf(Removed, Added, Gap, Removed, Added, Added, Gap, Removed, Added),
            one.change().lines.map { it.kind },
        )
        assertTrue(one.change().lines.none { it.kind == Same })
        assertEquals(Lines(4, 3), one.change().size, "Open wide includes the recorded edit still in progress")
    }
}
