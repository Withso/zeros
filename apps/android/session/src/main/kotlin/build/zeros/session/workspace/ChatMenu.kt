package build.zeros.session.workspace

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.RoomState
import build.zeros.core.rooms.RoomsState
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuAnchor
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosMenuLine
import build.zeros.design.ZerosMenuRole
import build.zeros.session.R

/** Copy or share has a page of its own in the menu of the chat. */
public enum class ChatMenuPage(
    @StringRes internal val title: Int,
) {
    Chat(R.string.session_more),
    Share(R.string.workspace_copy_or_share),
}

/** What the rows of [ChatMenu] do. */
public class ChatMenuActions(
    public val onNew: () -> Unit,
    /** Null where the chat can't go to a message. */
    public val onMessages: (() -> Unit)?,
    /** Null for a person who only watches, to whom the server tells no changes. */
    public val onChanges: (() -> Unit)?,
    public val onContext: (() -> Unit)?,
    public val onTools: (() -> Unit)?,
    public val onRename: () -> Unit,
    public val onMarkUnread: () -> Unit,
    public val onDetails: () -> Unit,
    public val showsInBetween: Boolean,
    public val onToggleInBetween: () -> Unit,
    public val onUnarchive: () -> Unit,
    public val onClose: () -> Unit,
    public val onPullRequest: (() -> Unit)? = null,
)

/**
 * Everything about the chat on screen: what to look at, what to do with it, and at the end how to put it away. What the
 * person can't do now isn't there. It belongs over the frame of the session, and each of its rows closes it first.
 */
@Composable
public fun ChatMenu(
    /** Null while the menu is closed. */
    page: ChatMenuPage?,
    onPage: (ChatMenuPage?) -> Unit,
    state: RoomsState,
    /** How many files changed in the workspace. Null while nobody knows. */
    changes: Int?,
    /** The workspace is archived, and the person may bring it back. */
    canUnarchive: Boolean,
    actions: ChatMenuActions,
    /** The rows of [ChatMenuPage.Share]. */
    content: @Composable () -> Unit,
) {
    val below = remember { ZerosMenuAnchor() }
    Box(Modifier.fillMaxWidth().padding(end = 12.dp), Alignment.TopEnd) { TitlePlace(below) }
    ZerosMenu(
        page = page,
        name = { stringResource(it.title) },
        onPage = onPage,
        anchor = below.takeIf { LocalDensity.current.isTitleHigh },
        parent = { if (it == ChatMenuPage.Share) ChatMenuPage.Chat else null },
        hasChecks = { it == ChatMenuPage.Chat },
    ) {
        when (it) {
            ChatMenuPage.Chat -> {
                Rows(state, changes, canUnarchive, actions, onShare = { onPage(ChatMenuPage.Share) }) { action ->
                    onPage(null)
                    action()
                }
            }

            ChatMenuPage.Share -> {
                content()
            }
        }
    }
}

@Composable
private fun Rows(
    state: RoomsState,
    changes: Int?,
    canUnarchive: Boolean,
    actions: ChatMenuActions,
    onShare: () -> Unit,
    close: (then: () -> Unit) -> Unit,
) {
    val room = state.current
    val isWritten = room != null && !room.isNew

    if (state.rights.canStart) Row(R.string.session_new_chat, R.drawable.ic_workspace_add) { close(actions.onNew) }
    actions.onMessages?.takeIf { isWritten }?.let {
        Row(R.string.workspace_your_messages, R.drawable.ic_workspace_list) { close(it) }
    }
    actions.onChanges?.let {
        ZerosMenuItem(
            stringResource(R.string.above_changes),
            { close(it) },
            icon = R.drawable.ic_workspace_changes,
            value = changes?.takeIf { count -> count > 0 }?.toString(),
        )
    }
    actions.onPullRequest?.let { Row(R.string.workspace_pull, R.drawable.ic_workspace_pull_request) { close(it) } }
    actions.onContext?.let { Row(R.string.workspace_chat_context, R.drawable.ic_workspace_gauge) { close(it) } }
    actions.onTools?.let { Row(R.string.workspace_chat_tools, R.drawable.ic_workspace_plug) { close(it) } }

    ZerosMenuLine()
    if (room != null && state.rights.canEdit) {
        Row(R.string.workspace_chat_rename, R.drawable.ic_workspace_rename) { close(actions.onRename) }
        if (room.canBeUnread) {
            Row(R.string.workspace_chat_mark_unread, R.drawable.ic_workspace_unread) { close(actions.onMarkUnread) }
        }
    }
    if (isWritten) {
        ZerosMenuItem(
            stringResource(R.string.workspace_copy_or_share),
            onShare,
            icon = R.drawable.ic_workspace_share,
            role = ZerosMenuRole.Opens,
        )
    }
    Row(R.string.workspace_chat_details, R.drawable.ic_workspace_details) { close(actions.onDetails) }
    ZerosMenuItem(
        stringResource(R.string.workspace_chat_in_between),
        { close(actions.onToggleInBetween) },
        icon = R.drawable.ic_chat_said,
        role = ZerosMenuRole.Switch(actions.showsInBetween),
    )

    val canClose = room != null && !room.isClosed && (room.isNew || state.rights.canEdit)
    if (canUnarchive || canClose) ZerosMenuLine()
    if (canUnarchive) Row(R.string.workspace_unarchive, R.drawable.ic_workspace_archive) { close(actions.onUnarchive) }
    if (canClose) Row(R.string.workspace_chat_close, R.drawable.ic_workspace_close) { close(actions.onClose) }
}

private val Room.canBeUnread: Boolean get() = !isNew && !isClosed && state != RoomState.Done

@Composable
private fun Row(
    text: Int,
    icon: Int,
    onClick: () -> Unit,
): Unit = ZerosMenuItem(stringResource(text), onClick, icon = icon)
