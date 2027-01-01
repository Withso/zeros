package build.zeros.core.changes

import build.zeros.core.CloudFailure
import build.zeros.core.ServerValue
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ChangesListTest {
    @Test
    fun `files stand in the order of the Mac`() {
        // This order comes from the Mac's own function.
        val expected =
            listOf(
                "$IOS/Sources/Home/A.swift",
                "$IOS/Sources/Home/B.swift",
                "$IOS/Tests/x.json",
                "$IOS/Zed.swift",
                "apps/a.txt",
                "src/a/x.kt",
                "src/a/Y.kt",
                "src/a.kt",
                "src/file10.kt",
                "src/file2.kt",
                "src/z.kt",
                "b.md",
                "README.md",
            )

        val files = expected.sorted().map { ChangesPhone.file(it) }.inOrder()

        assertEquals(expected, files.files.map { it.path })
        assertEquals(
            listOf("$IOS/Sources/Home", "$IOS/Tests", IOS, "apps", "src/a", "src", ""),
            files.folders.map { it.path },
        )
        assertEquals(files.files, files.folders.flatMap { it.files })
    }

    @Test
    fun `a file in conflict stands above all others`() {
        val files =
            listOf(
                ChangesPhone.file("a/1"),
                ChangesPhone.file("b/2", FileChange.Conflicted),
                ChangesPhone.file("b/1"),
            ).inOrder()

        assertEquals(listOf("b/2", "a/1", "b/1"), files.files.map { it.path })
        assertEquals(listOf("b", "a", "b"), files.folders.map { it.path })
    }

    @Test
    fun `a file that is named twice stands in the list once`() {
        val files = listOf(ChangesPhone.file("a"), ChangesPhone.file("a", FileChange.Conflicted)).inOrder().files

        assertEquals(listOf(true), files.map { it.isInConflict })
    }

    @Test
    fun `totals leave out what nobody counted`() {
        val counted = ChangesPhone.file("a").copy(additions = 5, deletions = 2)
        val binary = ChangesPhone.file("b.png")

        assertEquals(5 to 2, ChangedFiles(listOf(counted, binary)).let { it.additions to it.deletions })
        assertNull(ChangedFiles(listOf(binary)).additions)
        assertNull(ChangedFiles(emptyList()).deletions)
        assertEquals(emptyList(), ChangedFiles(emptyList()).folders)
    }

    @Test
    fun `a name and a folder come from the path`() {
        assertEquals("c.kt" to "a/b", ChangesPhone.file("a/b/c.kt").let { it.name to it.folder })
        assertEquals("c.kt" to "", ChangesPhone.file("c.kt").let { it.name to it.folder })
    }

    @Test
    fun `the changes of a turn come from the message that began it`() {
        val payload =
            """{"text":"Hi","turnSummary":{"status":"completed","files":[
                {"path":"b.kt","status":"modified","additions":6,"deletions":2},
                {"path":"a/new.kt","oldPath":"a/old.kt","status":"renamed","additions":0,"deletions":0},
                {"path":"c.png","status":"added","additions":0,"deletions":0,"binary":true},
                {"path":"d.kt","status":"typechange","additions":1,"deletions":1}]}}"""

        val turn = turnChanges("chat", "message", payload)

        assertEquals("chat" to "message", turn?.let { it.chatId to it.turnId })
        val files = turn?.files?.files.orEmpty()
        assertEquals(listOf("a/new.kt", "b.kt", "c.png", "d.kt"), files.map { it.path })
        assertEquals("a/old.kt", files[0].oldPath)
        assertNull(files[2].additions, "a picture has no lines")
        assertEquals(ServerValue.Unknown("typechange"), files[3].change)
        assertEquals(7 to 3, files.sumOf { it.additions ?: 0 } to files.sumOf { it.deletions ?: 0 })
        assertNull(turn?.files?.additions)
        assertNull(turn?.files?.deletions)
    }

    @Test
    fun `turns omit placeholder zeros while keeping a measured zero on either side`() {
        val payload =
            """{"turnSummary":{"status":"completed","files":[
                {"path":"a","status":"added","additions":0,"deletions":0,"tooLarge":true},
                {"path":"b","status":"added","additions":0,"deletions":0,"binary":true},
                {"path":"c","status":"modified","additions":0,"deletions":0},
                {"path":"d","status":"modified","additions":0,"deletions":2},
                {"path":"e","status":"added","additions":4,"deletions":0}]}}"""
        val files = requireNotNull(turnChanges("chat", "message", payload)).files.files
        assertEquals(listOf(null, null, null, 0, 4), files.map { it.additions })
        assertEquals(listOf(null, null, null, 2, 0), files.map { it.deletions })
    }

    @Test
    fun `a turn without changes has nothing to show`() {
        val files = """"files":[{"path":"a","status":"added"}]"""

        assertNull(turnChanges("c", "m", """{"text":"Hi"}"""))
        assertNull(turnChanges("c", "m", """{"turnSummary":null}"""))
        assertNull(turnChanges("c", "m", """{"turnSummary":{"status":"completed","files":[]}}"""))
        assertNull(turnChanges("c", "m", """{"turnSummary":{"status":"running",$files}}"""))
        assertNull(turnChanges("c", "m", "no json"))
        assertNull(turnChanges("c", "m", """{"turnSummary":{"files":"many"}}"""))
        assertTrue(turnChanges("c", "m", """{"turnSummary":{"status":"cancelled",$files}}""") != null)
        assertTrue(turnChanges("c", "m", """{"turnSummary":{"status":"later",$files}}""") != null)
    }

    @Test
    fun `each comparison asks Git for what it compares`() =
        runTest {
            val phone = ChangesPhone(this)
            phone.answer("git.diff", ChangesPhone.diff("a +1 -0"))

            phone.git().files(Comparison.WholeBranch, "develop") {}
            phone.git().files(Comparison.NotSaved, "develop") {}

            val diffs = phone.fields.filter { "mode" in it }
            assertEquals(listOf("worktree-vs-base", "worktree-vs-head"), diffs.map { it.text("mode") })
            assertEquals(listOf("develop", null), diffs.map { it.text("base") })
            assertTrue(diffs.all { it["summaryLimit"] == JsonPrimitive(0) })
            assertTrue(phone.fields.all { it.text("workspaceId") == phone.workspace.value.id })
        }

    @Test
    fun `new files come from the status with their lines counted`() =
        runTest {
            val phone = ChangesPhone(this)
            phone.answer("git.status", ChangesPhone.status(untracked = listOf("b/new.kt", "gone.kt", "a.png", "c.kt")))
            phone.answer("git.diff", ChangesPhone.diff("b/old.kt +1 -2"))
            phone.answer("file.read b/new.kt", """{"kind":"text","content":"one\ntwo\nthree"}""")
            phone.answer("file.read gone.kt", """{"kind":"error","error":"file no longer exists on disk"}""")
            phone.answer("file.read a.png", """{"kind":"image","dataUrl":"data:image/png;base64,AAAA"}""")
            phone.refuse("file.read c.kt")
            var names: ChangedFiles? = null

            val files = phone.git().files(Comparison.WholeBranch, "main") { names = it }

            assertEquals(listOf("b/new.kt", "b/old.kt", "a.png", "c.kt", "gone.kt"), names?.files?.map { it.path })
            assertEquals(listOf("b/new.kt", "b/old.kt", "a.png", "c.kt"), files.files.map { it.path })
            assertEquals(listOf(3, 1, null, null), files.files.map { it.additions })
            assertEquals(ServerValue.Known(FileChange.Untracked), files.files.first().change)
        }

    @Test
    fun `only the new files nearest to the top are read`() =
        runTest {
            val phone = ChangesPhone(this)
            val paths = List(40) { "deep/deeper/$it.kt" } + "top.kt"
            phone.answer("git.status", ChangesPhone.status(untracked = paths))
            phone.answer("git.diff", ChangesPhone.diff())
            phone.answer("file.read", """{"kind":"text","content":"one\n"}""")

            val files = phone.git().files(Comparison.NotSaved, "main") {}

            assertEquals(32, phone.asked.count { it.startsWith("file.read") })
            assertTrue("file.read top.kt" in phone.asked)
            assertEquals(41, files.files.size)
            assertEquals(32, files.additions)
        }

    @Test
    fun `a conflict is in the list once and a moved file knows its old name`() =
        runTest {
            val phone = ChangesPhone(this)
            phone.answer(
                "git.status",
                """{"staged":[{"path":"new.kt","oldPath":"old.kt","status":"renamed"}],"unstaged":[],"untracked":[],
                    "conflicted":[{"path":"b.kt","status":"conflicted"}]}""",
            )
            phone.answer("git.diff", ChangesPhone.diff("b.kt +1 -1", "new.kt +0 -0"))

            val files = phone.git().files(Comparison.NotSaved, "main") {}.files

            assertEquals(listOf("b.kt", "new.kt"), files.map { it.path })
            assertTrue(files[0].isInConflict)
            assertFalse(files[1].isInConflict)
            assertEquals("old.kt", files[1].oldPath)
        }

    @Test
    fun `an answer without a list is no empty list`() =
        runTest {
            val phone = ChangesPhone(this)
            phone.answer("git.diff", """{"hunks":[{}]}""")

            val failure =
                assertFailsWith<CloudFailure> { phone.git().files(Comparison.NotSaved, "main") {} }

            assertEquals(CloudFailure.Reason.Unreadable, failure.reason)
        }

    private companion object {
        const val IOS = "apps/" + "ios"
    }
}
