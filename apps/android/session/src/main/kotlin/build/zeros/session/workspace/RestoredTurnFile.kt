package build.zeros.session.workspace

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.res.stringResource
import build.zeros.core.Workspace
import build.zeros.core.changes.TurnChangesReader
import build.zeros.core.changes.WorkspaceChanges
import build.zeros.core.chat.Chat
import build.zeros.session.R
import kotlinx.coroutines.flow.first

/** Only the destination belongs in saved state. The patch and the file list can be large. */
private class ReturnToFile(
    saved: List<String> = emptyList(),
) {
    var pending by mutableStateOf(saved)
    var failed by mutableStateOf(false)
}

@Composable
internal fun WorkspaceDesk.restoringTurnFile(
    changes: WorkspaceChanges,
    workspace: Workspace,
    repository: String?,
): Boolean {
    val address = workspace.address ?: return false
    val owner = listOf(address.placement.wireName, address.organizationId, address.workspaceId)
    val visit =
        rememberSaveable(
            changes,
            saver =
                listSaver<ReturnToFile, String>(
                    save = { visit ->
                        val file = changes.state.value.file
                        file?.turn?.let { owner + listOf(it.chatId, it.turnId, file.file.path) } ?: visit.pending
                    },
                    restore = { ReturnToFile(it) },
                ),
        ) { ReturnToFile() }
    val saved = visit.pending
    if (saved.isEmpty() || opened.pages.lastOrNull() != DeskPage.Changes) return false
    val current = chat
    LaunchedEffect(saved, current, repository, visit.failed) {
        val (chatId, turnId, path) = saved.drop(owner.size)
        if (current == null || current.address.chatId != chatId || current.address.workspace != address ||
            saved.take(owner.size) != owner
        ) {
            closePage()
            return@LaunchedEffect
        }
        if (visit.failed) return@LaunchedEffect
        val payload = current.openingOf(turnId)
        val turn = payload?.let { TurnChangesReader().read(chatId, turnId, it) }
        if (turn == null) {
            val history = current.state.value
            val complete = history.transcript?.isComplete == true && history.readAt != null && history.failure == null
            if (complete || history.failure?.status == NOT_FOUND) closePage() else visit.failed = true
            return@LaunchedEffect
        }
        changes.open(turn, repository = repository)
        turn.files.files
            .find { it.path == path }
            ?.let(changes::openFile)
        visit.pending = emptyList()
    }
    WorkspacePage(stringResource(R.string.above_changes), ::closePage) {
        if (visit.failed) {
            PageQuiet(
                text = stringResource(R.string.workspace_file_failed),
                action = stringResource(R.string.chat_try_again),
            ) { visit.failed = false }
        } else {
            PageLoader(stringResource(R.string.chat_text_file_loading))
        }
    }
    return true
}

/** A saved transcript can be just the tail of the session. */
private suspend fun Chat.openingOf(id: String): String? {
    var history = state.first { it.transcript != null || it.failure != null }
    repeat(PAGES_PER_ATTEMPT + 1) { loaded ->
        val page = history.transcript
        page?.opening?.takeIf { it.id == id }?.let { return it.payload }
        page?.messages?.find { it.id == id }?.let { return it.payload }
        if (loaded == PAGES_PER_ATTEMPT || history.failure?.status == NOT_FOUND) return null
        if (page == null || page.isComplete) {
            if (loaded > 0 || (history.readAt != null && history.failure == null)) return null
            refresh()
        } else {
            loadOlder()
        }
        history = state.value
        val next = history.transcript ?: return null
        if (history.failure != null) return null
        if (page != null && !page.isComplete && !next.isComplete &&
            next.messageCount - next.messages.size >= page.messageCount - page.messages.size
        ) {
            return null
        }
    }
    return null
}

private const val PAGES_PER_ATTEMPT = 4
private const val NOT_FOUND = 404
