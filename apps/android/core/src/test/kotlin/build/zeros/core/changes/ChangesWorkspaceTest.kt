package build.zeros.core.changes

import build.zeros.core.CloudFailure
import build.zeros.core.ServerValue
import build.zeros.core.WorkspaceState
import build.zeros.core.link.LinkState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

private const val BRANCH = "git.diff worktree-vs-base"
private const val HEAD = "git.diff worktree-vs-head"

@OptIn(ExperimentalCoroutinesApi::class)
class ChangesWorkspaceTest {
    @Test
    fun `it reads only while it is open`() =
        runTest {
            val phone = phone()
            val changes = phone.changes()
            changes.changed()
            advanceTimeBy(5.seconds)
            assertEquals(emptyList(), phone.asked)

            changes.open()
            assertTrue(changes.state.value.isLoading)
            assertNull(changes.state.value.files)
            runCurrent()

            assertEquals(Comparison.WholeBranch, changes.state.value.comparison)
            assertEquals(listOf(Comparison.WholeBranch, Comparison.NotSaved), changes.state.value.comparisons)
            assertEquals(listOf("a.kt", "b.kt"), changes.state.value.names)
            assertFalse(changes.state.value.isLoading)

            changes.close()
            phone.asked.clear()
            changes.changed()
            advanceTimeBy(5.seconds)
            assertEquals(emptyList(), phone.asked)
            assertEquals(listOf("a.kt", "b.kt"), changes.state.value.names, "the next time starts with these")
        }

    @Test
    fun `a turn opens with its own files and also while the workspace sleeps`() =
        runTest {
            val phone = phone()
            phone.asleep()
            val changes = phone.changes()

            changes.open(TURN)
            runCurrent()

            val state = changes.state.value
            assertEquals(Comparison.ThisTurn, state.comparison)
            assertEquals(Comparison.entries, state.comparisons)
            assertEquals(listOf("turn.kt"), state.names)
            assertEquals(Wakefulness.Asleep, state.wakefulness)
            assertFalse(state.isLoading)
            assertEquals(emptyList(), phone.asked)

            changes.close()
            changes.open()
            assertEquals(listOf(Comparison.WholeBranch, Comparison.NotSaved), changes.state.value.comparisons)
        }

    @Test
    fun `an answer for another comparison never takes its place`() =
        runTest {
            val phone = phone()
            val late = CompletableDeferred<String>()
            phone.answers[BRANCH] = { late.await() }
            phone.answer(HEAD, ChangesPhone.diff("c.kt +1 -1"))
            val changes = phone.changes()
            changes.open()
            runCurrent()

            changes.compare(Comparison.NotSaved)
            assertNull(changes.state.value.files)
            runCurrent()
            late.complete(ChangesPhone.diff("late.kt +1 -1"))
            runCurrent()

            assertEquals(listOf("c.kt"), changes.state.value.names)
            phone.answers[BRANCH] = { CompletableDeferred<String>().await() }
            changes.compare(Comparison.WholeBranch)
            assertNull(changes.state.value.files)
            changes.compare(Comparison.NotSaved)
            assertEquals(listOf("c.kt"), changes.state.value.names, "what was read before is there at once")
        }

    @Test
    fun `a read that fails keeps the old list and says so`() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            phone.refuse(BRANCH)

            changes.refresh()
            assertEquals(listOf("a.kt", "b.kt"), changes.state.value.names)
            assertEquals(
                CloudFailure.Reason.Unreachable,
                changes.state.value.failure
                    ?.reason,
            )
            assertFalse(changes.state.value.isLoading)

            changes.compare(Comparison.NotSaved)
            assertNull(changes.state.value.failure, "the other comparison didn't fail")
            changes.compare(Comparison.WholeBranch)
            assertNull(changes.state.value.failure, "it is only being read")
            phone.answer(BRANCH, ChangesPhone.diff("a.kt +1 -0"))
            changes.refresh()
            assertEquals(listOf("a.kt"), changes.state.value.names)
            assertNull(changes.state.value.failure)
        }

    @Test
    fun `the first read can fail`() =
        runTest {
            val phone = phone()
            phone.refuse("git.status", "NOT_A_REPOSITORY")
            val changes = phone.opened()

            assertNull(changes.state.value.files)
            assertEquals(
                "NOT_A_REPOSITORY",
                changes.state.value.failure
                    ?.code,
            )
        }

    @Test
    fun `names are there before the lines are counted`() =
        runTest {
            val phone = phone()
            val lines = CompletableDeferred<String>()
            phone.answer("git.status", ChangesPhone.status(untracked = listOf("new.kt")))
            phone.answers["file.read new.kt"] = { lines.await() }
            val changes = phone.opened()

            assertEquals(listOf("a.kt", "b.kt", "new.kt"), changes.state.value.names)
            assertTrue(changes.state.value.isLoading)
            lines.complete("""{"kind":"text","content":"1\n2\n"}""")
            runCurrent()
            assertEquals(
                2,
                changes.state.value.files
                    ?.files
                    ?.last()
                    ?.additions,
            )
            assertFalse(changes.state.value.isLoading)

            phone.answers["file.read new.kt"] = { CompletableDeferred<String>().await() }
            changes.changed()
            advanceTimeBy(1.seconds)
            assertEquals(
                2,
                changes.state.value.files
                    ?.files
                    ?.last()
                    ?.additions,
                "an old number is better than none",
            )
        }

    @Test
    fun `many changes in a row take two reads`() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            phone.asked.clear()

            repeat(10) {
                changes.changed()
                advanceTimeBy(20)
            }
            advanceTimeBy(5.seconds)

            assertTrue(phone.asked.count { it == BRANCH } in 1..2)
            assertFalse(changes.state.value.isLoading)
        }

    @Test
    fun `a change during a read leads to another one`() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            val old = CompletableDeferred<String>()
            phone.answers[BRANCH] = { old.await() }
            changes.changed()
            advanceTimeBy(1.seconds)

            phone.answer(BRANCH, ChangesPhone.diff("new.kt +1 -0"))
            changes.changed()
            old.complete(ChangesPhone.diff("old.kt +1 -0"))
            runCurrent()
            assertEquals(listOf("old.kt"), changes.state.value.names)
            advanceTimeBy(1.seconds)

            assertEquals(listOf("new.kt"), changes.state.value.names)
        }

    @Test
    fun `the list appears by itself when the workspace wakes up`() =
        runTest {
            val phone = phone()
            phone.asleep()
            val changes = phone.opened()
            assertEquals(Wakefulness.Asleep, changes.state.value.wakefulness)
            assertEquals(emptyList(), phone.asked)

            phone.change { copy(state = ServerValue.Known(WorkspaceState.Running)) }
            assertEquals(Wakefulness.Starting, changes.state.value.wakefulness)
            phone.link.value = LinkState.Open
            runCurrent()

            assertEquals(listOf("a.kt", "b.kt"), changes.state.value.names)
        }

    @Test
    fun `it waits with reading while the workspace sleeps and keeps what it knows`() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            phone.asleep()
            phone.asked.clear()

            changes.refresh()

            assertEquals(emptyList(), phone.asked)
            assertEquals(listOf("a.kt", "b.kt"), changes.state.value.names)
            assertFalse(changes.state.value.isLoading)
        }

    @Test
    fun `another base branch makes the old comparison worthless`() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            phone.answers[BRANCH] = { CompletableDeferred<String>().await() }

            phone.change { copy(baseBranch = "develop") }

            assertNull(changes.state.value.files)
            assertEquals("develop", phone.fields.last { "base" in it }.text("base"))
        }

    @Test
    fun `who may only look sees the turn and no more`() =
        runTest {
            val phone = phone()
            val changes = phone.changes(phone.sleep(viewer = "someone else"))
            changes.open(TURN)
            runCurrent()

            assertEquals(listOf(Comparison.ThisTurn), changes.state.value.comparisons)
            assertFalse(changes.state.value.opensFiles)
            changes.openFile(TURN.files.files.single())
            runCurrent()
            assertNull(changes.state.value.file)
            assertEquals(emptyList(), phone.asked)
            assertFalse(changes.state.value.offersPullRequest)
        }

    @Test
    fun `a workspace without Git compares nothing`() =
        runTest {
            val phone = phone()
            phone.change { copy(capabilities = capabilities.copy(git = false)) }
            val changes = phone.opened()

            assertEquals(emptyList(), changes.state.value.comparisons)
            assertEquals(emptyList(), phone.asked)
        }

    @Test
    fun `a file knows its place and the files beside it`() =
        runTest {
            val phone = phone()
            phone.answer(BRANCH, ChangesPhone.diff("a.kt +1 -0", "b.kt +2 -0", "c.kt +3 -0"))
            phone.answer("git.diff b.kt", ChangesPhone.patch("@@ -1 +1 @@", "-a", "+b"))
            val changes = phone.opened()

            changes.openFile(changes.file("b.kt"))
            var file = assertNotNull(changes.state.value.file)
            assertEquals(2 to 3, file.position to file.count)
            assertEquals("a.kt" to "c.kt", file.before?.path to file.next?.path)
            assertNull(file.content)
            runCurrent()
            assertEquals(
                2,
                assertIs<FileContent.Lines>(
                    changes.state.value.file
                        ?.content,
                ).rows.size,
            )

            changes.openFile(changes.file("a.kt"))
            file = assertNotNull(changes.state.value.file)
            assertNull(file.before)
            assertNull(file.content, "never the lines of another file")
            changes.closeFile()
            assertNull(changes.state.value.file)
        }

    @Test
    fun `a file that was read is there at once until something changes`() =
        runTest {
            val phone = phone()
            phone.answer("git.diff a.kt", ChangesPhone.patch("@@ -1 +1 @@", "-a", "+b"))
            val changes = phone.opened()
            changes.openFile(changes.file("a.kt"))
            runCurrent()
            changes.closeFile()
            changes.openFile(changes.file("a.kt"))
            assertNotNull(
                changes.state.value.file
                    ?.content,
            )
            runCurrent()
            assertEquals(1, phone.asked.count { it == "git.diff a.kt" })

            phone.answer("git.diff a.kt", ChangesPhone.patch("@@ -1 +1,2 @@", "-a", "+b", "+c"))
            changes.changed()
            advanceTimeBy(1.seconds)
            assertEquals(
                3,
                assertIs<FileContent.Lines>(
                    changes.state.value.file
                        ?.content,
                ).rows.size,
            )
        }

    @Test
    fun `a file that is being read isn't asked for again when the list comes`() =
        runTest {
            val phone = phone()
            val list = CompletableDeferred<String>()
            val lines = CompletableDeferred<String>()
            val changes = phone.opened()
            phone.answers[BRANCH] = { list.await() }
            phone.answers["git.diff a.kt"] = { lines.await() }
            changes.changed()
            advanceTimeBy(1.seconds)
            changes.openFile(changes.file("a.kt"))
            runCurrent()

            list.complete(ChangesPhone.diff("a.kt +1 -0"))
            runCurrent()
            lines.complete(ChangesPhone.patch("@@ -1 +1 @@", "-a", "+b"))
            runCurrent()

            assertEquals(1, phone.asked.count { it == "git.diff a.kt" })
            assertNotNull(
                changes.state.value.file
                    ?.content,
            )
        }

    @Test
    fun `a page that comes back is as it was left`() =
        runTest {
            val phone = phone()
            phone.answer("turns.diff turn.kt", ChangesPhone.patch("@@ -1 +1 @@", "-a", "+b"))
            val changes = phone.changes()
            changes.open(TURN)
            changes.openFile(changes.file("turn.kt"))
            runCurrent()

            changes.close()
            changes.reopen()
            runCurrent()

            assertEquals(Comparison.ThisTurn, changes.state.value.comparison)
            assertNotNull(
                changes.state.value.file
                    ?.content,
            )
            assertEquals(2, phone.asked.count { it == "turns.diff turn.kt" })
        }

    @Test
    fun `a file left before its lines came is read the next time`() =
        runTest {
            val phone = phone()
            phone.answers["git.diff a.kt"] = { CompletableDeferred<String>().await() }
            val changes = phone.opened()
            changes.openFile(changes.file("a.kt"))
            runCurrent()
            changes.closeFile()
            phone.answer("git.diff a.kt", ChangesPhone.patch("@@ -1 +1 @@", "-a", "+b"))

            changes.openFile(changes.file("a.kt"))
            runCurrent()

            assertNotNull(
                changes.state.value.file
                    ?.content,
            )
        }

    @Test
    fun `a file that can't be read says so and tries again`() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            phone.answers -= "git.diff"
            changes.openFile(changes.file("a.kt"))
            runCurrent()
            assertEquals(
                CloudFailure.Reason.Unreachable,
                changes.state.value.file
                    ?.failure
                    ?.reason,
            )
            assertNull(
                changes.state.value.file
                    ?.content,
            )

            phone.answer("git.diff a.kt", ChangesPhone.patch("@@ -1 +1 @@", "-a", "+b"))
            changes.refresh()
            assertNull(
                changes.state.value.file
                    ?.failure,
            )
            assertNotNull(
                changes.state.value.file
                    ?.content,
            )
        }

    @Test
    fun `an open file that is no longer in the list stays open`() =
        runTest {
            val phone = phone()
            phone.answer("git.diff a.kt", ChangesPhone.patch("@@ -1 +1 @@", "-a", "+b"))
            val changes = phone.opened()
            changes.openFile(changes.file("a.kt"))
            runCurrent()

            phone.answer(BRANCH, ChangesPhone.diff("b.kt +2 -0"))
            changes.refresh()

            val file = assertNotNull(changes.state.value.file)
            assertEquals("a.kt", file.file.path)
            assertNull(file.position)
            assertNull(file.before)
            assertNull(file.next)
        }

    @Test
    fun `the lines of a turn are read once and for this turn`() =
        runTest {
            val phone = phone()
            phone.answer("turns.diff turn.kt", ChangesPhone.patch("@@ -1 +1 @@", "-a", "+b"))
            val changes = phone.changes()
            changes.open(TURN)
            changes.openFile(changes.file("turn.kt"))
            runCurrent()
            changes.changed()
            advanceTimeBy(2.seconds)
            assertEquals(1, phone.asked.count { it == "turns.diff turn.kt" })

            changes.open(TURN.copy(turnId = "another"))
            changes.openFile(changes.file("turn.kt"))
            assertNull(
                changes.state.value.file
                    ?.content,
            )
            runCurrent()
            assertEquals("another", phone.fields.last { "turnId" in it }.text("turnId"))
        }

    @Test
    fun `reopening a turn reads a later patch even with identical line counts`() =
        runTest {
            val phone = phone()
            val changes = phone.changes()
            for (text in listOf("first", "second")) {
                phone.answer("turns.diff turn.kt", ChangesPhone.patch("@@ -1 +1 @@", "-old", "+$text"))
                changes.open(TURN)
                changes.openFile(changes.file("turn.kt"))
                runCurrent()
                assertEquals(text, changes.lastLine())
                changes.closeFile()
            }
        }

    @Test
    fun `refresh rereads the same historical path even when counts did not change`() =
        runTest {
            val phone = phone()
            val changes = phone.changes()
            phone.answer("turns.diff turn.kt", ChangesPhone.patch("@@ -1 +1 @@", "-old", "+first"))
            changes.open(TURN)
            changes.openFile(changes.file("turn.kt"))
            runCurrent()
            assertEquals("first", changes.lastLine())
            phone.answer("turns.diff turn.kt", ChangesPhone.patch("@@ -1 +1 @@", "-old", "+later"))
            changes.refresh()
            assertEquals("later", changes.lastLine())
        }

    @Test
    fun `a skipped file says why its lines are missing without asking for an empty patch`() =
        runTest {
            val phone = phone()
            phone.answer("turns.diff", """{"patch":""}""")
            val changes = phone.changes()
            val file = """{"path":"big","status":"added","additions":0,"deletions":0,"tooLarge":true}"""
            val summary = """{"turnSummary":{"status":"completed","files":[$file]}}"""
            val turn = requireNotNull(turnChanges("chat", "message", summary))
            changes.open(turn)
            changes.openFile(changes.file("big"))
            runCurrent()
            assertEquals(
                FileContent.TooLarge(null),
                changes.state.value.file
                    ?.content,
            )
            assertFalse("turns.diff big" in phone.asked)
        }

    @Test
    fun `a new file in a past turn is read from the patch and never from the checkout`() =
        runTest {
            val phone = phone()
            phone.answer("turns.diff turn.kt", ChangesPhone.patch("@@ -0,0 +1 @@", "+original"))
            val changes = phone.changes()
            val file =
                TURN.files.files
                    .single()
                    .copy(change = ServerValue.Known(FileChange.Untracked))
            changes.open(TURN.copy(files = ChangedFiles(listOf(file))))
            changes.openFile(file)
            runCurrent()
            assertEquals("original", changes.lastLine())
            assertEquals("message", phone.fields.last { "turnId" in it }.text("turnId"))
        }

    @Test
    fun `identical turn and file names in another chat read their own patch`() =
        runTest {
            val phone = phone()
            phone.answer("turns.diff turn.kt", ChangesPhone.patch("@@ -1 +1 @@", "-old", "+first"))
            val changes = phone.changes()
            changes.open(TURN)
            changes.openFile(changes.file("turn.kt"))
            runCurrent()
            phone.answer("turns.diff turn.kt", ChangesPhone.patch("@@ -1 +1 @@", "-old", "+second"))
            changes.open(TURN.copy(chatId = "other"))
            changes.openFile(changes.file("turn.kt"))
            assertNull(
                changes.state.value.file
                    ?.content,
            )
            runCurrent()
            assertEquals("other", phone.fields.last { "turnId" in it }.text("chatId"))
        }

    @Test
    fun `an open file waits for the workspace`() =
        runTest {
            val phone = phone()
            phone.answer("turns.diff turn.kt", ChangesPhone.patch("@@ -1 +1 @@", "-a", "+b"))
            phone.asleep()
            val changes = phone.changes()
            changes.open(TURN)
            changes.openFile(changes.file("turn.kt"))
            runCurrent()
            assertNull(
                changes.state.value.file
                    ?.content,
            )

            phone.link.value = LinkState.Open
            runCurrent()
            assertNotNull(
                changes.state.value.file
                    ?.content,
            )
        }

    @Test
    fun `two who refresh at once get the same answer`() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            val first = async { changes.refresh() }
            val second = async { changes.refresh() }
            first.await()
            second.await()

            assertFalse(changes.state.value.isLoading)
            assertEquals(listOf("a.kt", "b.kt"), changes.state.value.names)
        }

    @Test
    fun `a refresh ends while files keep changing`() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            phone.keepsChanging(changes)

            val refresh = async { changes.refresh() }
            advanceTimeBy(1.seconds)
            assertTrue(refresh.isCompleted)

            phone.answer(BRANCH, ChangesPhone.diff("new.kt +1 -0"))
            advanceTimeBy(2.seconds)
            assertEquals(listOf("new.kt"), changes.state.value.names, "it goes on by itself")
        }

    @Test
    fun `the lines of a file come while files keep changing`() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            phone.keepsChanging(changes)
            var lines = "+b"
            phone.answers["git.diff a.kt"] = {
                val now = lines
                delay(3.seconds)
                ChangesPhone.patch("@@ -1 +1 @@", "-a", now)
            }
            changes.openFile(changes.file("a.kt"))
            advanceTimeBy(4.seconds)
            assertEquals("b", changes.lastLine())

            lines = "+c"
            val refresh = async { changes.refresh() }
            advanceTimeBy(4.seconds)
            assertTrue(refresh.isCompleted)
            assertEquals("c", changes.lastLine())
        }

    @Test
    fun `a file that changed while it was read is read again`() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            val old = CompletableDeferred<String>()
            phone.answers["git.diff a.kt"] = { old.await() }
            changes.openFile(changes.file("a.kt"))
            changes.changed()
            advanceTimeBy(1.seconds)
            assertFalse(changes.state.value.isLoading, "the list is there")

            phone.answer("git.diff a.kt", ChangesPhone.patch("@@ -1 +1 @@", "-a", "+new"))
            old.complete(ChangesPhone.patch("@@ -1 +1 @@", "-a", "+old"))
            runCurrent()

            assertEquals("new", changes.lastLine())
            advanceTimeBy(5.seconds)
            assertEquals(2, phone.asked.count { it == "git.diff a.kt" })
        }

    @Test
    fun `lines against the old base never come`() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            val old = CompletableDeferred<String>()
            phone.answers["git.diff a.kt"] = { old.await() }
            changes.openFile(changes.file("a.kt"))
            runCurrent()
            phone.answer("git.diff a.kt", ChangesPhone.patch("@@ -1 +1 @@", "-a", "+new"))

            phone.change { copy(baseBranch = "develop") }
            old.complete(ChangesPhone.patch("@@ -1 +1 @@", "-a", "+old"))
            runCurrent()

            assertEquals("new", changes.lastLine())
        }

    /** A read takes a while, and a build writes one file after the other. */
    private fun ChangesPhone.keepsChanging(changes: WorkspaceChanges) {
        answers["git.status"] = {
            delay(200.milliseconds)
            ChangesPhone.status()
        }
        test.backgroundScope.launch {
            while (true) {
                changes.changed()
                delay(100.milliseconds)
            }
        }
    }

    private fun WorkspaceChanges.lastLine(): String? =
        (state.value.file?.content as? FileContent.Lines)
            ?.rows
            ?.filterIsInstance<FileRow.Line>()
            ?.last()
            ?.text

    private fun TestScope.phone() =
        ChangesPhone(this).apply { answer("git.diff", ChangesPhone.diff("a.kt +1 -0", "b.kt +2 -1")) }

    private fun ChangesPhone.asleep() {
        link.value = LinkState.Asleep
        change { copy(state = ServerValue.Known(WorkspaceState.Stopped)) }
    }

    private fun ChangesPhone.opened() = changes().also { it.open() }.also { test.runCurrent() }

    private fun WorkspaceChanges.file(path: String) =
        state.value.files!!
            .files
            .first { it.path == path }

    private companion object {
        val TURN =
            TurnChanges(
                "chat",
                "message",
                ChangedFiles(listOf(ChangesPhone.file("turn.kt").copy(additions = 1, deletions = 1))),
            )
    }
}
