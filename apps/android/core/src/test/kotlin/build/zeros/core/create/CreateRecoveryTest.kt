package build.zeros.core.create

import build.zeros.core.composer.Draft
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.Words
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class CreateRecoveryTest {
    private val initial = Draft(Words("First"), listOf(Tile("notes", TileContent.PastedText("Notes"))))
    private val selection =
        CreateDraft("org", project = CreateProject("org", "Library", listOf(CreateRepository("org/library", "main"))))
    private val stopped =
        PendingCreate(
            "one",
            0,
            selection,
            Draft(),
            listOf(CreateMessage("message", initial, 0)),
            CreateStage.Stopped,
            body = "request",
            key = "one",
            stopped = true,
        )

    private fun state(item: PendingCreate) = CreateState(selection, pending = mapOf(item.id to item))

    @Test
    fun aStoppedStartReturnsTheWholeMessageOnlyWhenSafe() {
        val before = state(stopped)
        val restored = before.recover(stopped.id, explicit = false)
        assertEquals(initial, restored?.draft?.field)
        assertEquals(emptyMap(), restored?.pending)
        assertNull(state(stopped.copy(visible = true)).recover("one", explicit = false))
        assertNull(state(stopped.copy(dispatched = true)).recover("one", explicit = false))
        assertNull(state(stopped.copy(field = Draft(Words("Another")))).recover("one", explicit = false))
        assertNull(before.copy(draft = selection.copy(revision = 3)).recover("one", explicit = false))
        assertNull(before.copy(draft = selection.copy(field = initial)).recover("one", explicit = true))
    }

    @Test
    fun aDeletedWorkspaceReturnsOneDraftAtATimeAndNeverRetries() {
        val other = Draft(Words("Next"))
        val item =
            stopped.copy(
                stopped = false,
                stage = CreateStage.Failed,
                problem = CreateProblem.Deleted,
                field = other,
            )
        assertNull(state(item).recover("one", explicit = false))
        val next = requireNotNull(state(item).recover("one", explicit = true))
        assertEquals(initial, next.draft.field)
        assertEquals(other, next.pending.getValue("one").field)
        assertNull(next.recover("one", explicit = true))
        assertEquals(
            other,
            next
                .copy(draft = selection)
                .recover("one", explicit = true)
                ?.draft
                ?.field,
        )
    }
}
