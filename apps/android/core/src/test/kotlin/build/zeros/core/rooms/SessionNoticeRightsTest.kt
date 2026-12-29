package build.zeros.core.rooms

import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceState
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class SessionNoticeRightsTest {
    /** The rights that are there, in letters: write, stop, edit chats, start, archive, unarchive, then what is said. */
    private fun rights(workspace: Workspace): String =
        with(SessionRights.of(workspace, "me")) {
            listOf(
                mayWrite to "write",
                mayStop to "stop",
                mayEditChats to "edit",
                mayStart to "start",
                mayArchive to "archive",
                mayUnarchive to "unarchive",
                isArchived to "(archived)",
                isViewOnly to "(view only)",
            ).filter { it.first }.joinToString(" ") { it.second }
        }

    private fun assertRights(vararg cases: Triple<String, Workspace, String>) {
        for ((name, workspace, expected) in cases) assertEquals(expected, rights(workspace), name)
    }

    private val mine = ownWorkspace()
    private val someones =
        mine.copy(creatorUserId = "maya", following = false, readOnly = true, canManage = false, canExecute = false)

    @Test
    fun `only an available unarchived workspace offers its tools`() {
        fun offersTools(workspace: Workspace) = SessionRights.of(workspace, "me").mayReadTools

        assertTrue(offersTools(someones))
        assertTrue(offersTools(ownWorkspace(WorkspaceState.Stopped)))
        assertFalse(offersTools(someones.copy(archivedAt = ARCHIVED)))
        assertFalse(offersTools(someones.copy(creatorUserId = null)))
        assertFalse(offersTools(ownWorkspace(WorkspaceState.Deleting)))
        assertFalse(offersTools(ownWorkspace(WorkspaceState.Deleted)))
    }

    @Test
    fun `whose workspace it is decides`() {
        assertRights(
            Triple("creator", mine, "write stop edit archive"),
            Triple("member", someones, "(view only)"),
            Triple("admin", someones.copy(canManage = true), "archive (view only)"),
            Triple(
                "member where all may write",
                someones.copy(readOnly = false, canExecute = true),
                "write stop edit",
            ),
            Triple(
                "admin where all may write",
                someones.copy(readOnly = false, canExecute = true, canManage = true),
                "write stop edit archive",
            ),
            Triple("its creator has gone", someones.copy(creatorUserId = null, canManage = true), "(view only)"),
            Triple("somebody else's, without any fields of a team", mine.copy(creatorUserId = "maya"), "(view only)"),
            Triple("a server that can't rename sessions", mine.copy(chatEdits = null), "write stop archive"),
        )
    }

    @Test
    fun `what is archived is only read, until somebody brings it back`() {
        val archived = ownWorkspace(WorkspaceState.Stopped).copy(archivedAt = ARCHIVED)

        assertRights(
            Triple("creator", archived, "unarchive (archived)"),
            Triple(
                "still stopping",
                archived.copy(state = ServerValue.Known(WorkspaceState.Stopping)),
                "unarchive (archived)",
            ),
            Triple("member", someones.copy(archivedAt = ARCHIVED), "(archived) (view only)"),
            Triple(
                "admin, who may archive but not start",
                someones.copy(canManage = true, archivedAt = ARCHIVED),
                "(archived) (view only)",
            ),
        )
    }

    @Test
    fun `the state of the computer decides about the rest`() {
        val failed = ownWorkspace(WorkspaceState.Failed)

        assertRights(
            Triple("asleep", ownWorkspace(WorkspaceState.Stopped), "write stop edit start archive"),
            Triple("being made", ownWorkspace(WorkspaceState.Creating), "write stop edit"),
            Triple("starting", ownWorkspace(WorkspaceState.Starting), "write stop edit archive"),
            Triple("being deleted", ownWorkspace(WorkspaceState.Deleting), ""),
            Triple("failed for good", failed.copy(errorCode = "checkpoint_corrupt"), "stop edit archive"),
            Triple("failed, can start", failed.copy(recoverable = true), "write stop edit start archive"),
            Triple(
                "failed while it was restored",
                failed.copy(errorCode = "checkpoint_download_failed"),
                "write stop edit start archive",
            ),
            Triple(
                "a state of a newer server",
                mine.copy(state = ServerValue.Unknown("restoring")),
                "write stop edit archive",
            ),
        )
    }
}
