package build.zeros.session.workspace

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.RoomsState
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuAnchor
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosMenuLine
import build.zeros.design.ZerosMenuRole
import build.zeros.design.zerosMenuButton
import build.zeros.session.R
import build.zeros.session.titleName
import build.zeros.session.titlePadding
import build.zeros.session.titlePlace

/**
 * The chats of the workspace, in a menu below its title. It belongs over the frame of the session, and each of its rows
 * closes it first.
 */
@Composable
public fun ChatsMenu(
    isOpen: Boolean,
    state: RoomsState,
    onClose: () -> Unit,
    /** Another one than the chat on screen. */
    onOpen: (Room) -> Unit,
    onNew: () -> Unit,
    onAll: () -> Unit,
) {
    val anchor = remember { ZerosMenuAnchor(GAP) }
    // It begins a little left of the words and covers the end of the bar.
    TitlePlace(anchor, Modifier.padding(start = 48.dp))
    val then = { action: () -> Unit ->
        onClose()
        action()
    }
    ZerosMenu(
        page = if (isOpen) Unit else null,
        name = { stringResource(R.string.workspace_chats) },
        onPage = { if (it == null) onClose() },
        anchor = anchor,
    ) {
        Rows(
            state,
            onOpen = { room -> then { if (room.id != state.current?.id) onOpen(room) } },
            onNew = { then(onNew) },
            onAll = { then(onAll) },
        )
    }
}

/** As high as the title of the frame, so a menu never covers its words, which fill the bar when the text is large. */
@Composable
internal fun TitlePlace(
    anchor: ZerosMenuAnchor,
    modifier: Modifier = Modifier,
) {
    Spacer(
        modifier
            .statusBarsPadding()
            .size(1.dp, LocalDensity.current.titleHeight - GAP)
            .zerosMenuButton(anchor),
    )
}

private val Density.titleHeight: Dp get() = maxOf(titlePadding + line(titleName) + line(titlePlace), BAR - 4.dp)

/** The title goes down further than where the menus without a place of their own begin. */
internal val Density.isTitleHigh: Boolean get() = titleHeight > BAR - 4.dp

/** The height of one line. It grows with the letters, which Android makes less large the larger they were before. */
private fun Density.line(style: TextStyle): Dp = style.fontSize.toDp() * (style.lineHeight.value / style.fontSize.value)

@Composable
private fun Rows(
    state: RoomsState,
    onOpen: (Room) -> Unit,
    onNew: () -> Unit,
    onAll: () -> Unit,
) {
    val rooms = state.menu()
    for (room in rooms) {
        val isCurrent = room.id == state.current?.id
        val spoken =
            listOfNotNull(R.string.workspace_chats_current.takeIf { isCurrent }, room.state.word)
                .map { stringResource(it) }
                .joinToString()
        ZerosMenuItem(
            text = room.name(),
            onClick = { onOpen(room) },
            modifier = if (spoken.isEmpty()) Modifier else Modifier.semantics { stateDescription = spoken },
            role = ZerosMenuRole.Choice(isCurrent),
        ) { Box(Modifier.width(18.dp), Alignment.Center) { ChatSign(room) } }
    }
    if (rooms.isNotEmpty()) ZerosMenuLine()
    if (state.rights.canStart) {
        ZerosMenuItem(stringResource(R.string.session_new_chat), onNew, icon = R.drawable.ic_workspace_add)
    }
    ZerosMenuItem(stringResource(R.string.workspace_chats_all), onAll, icon = R.drawable.ic_workspace_list)
}

/** The least height of the bar with the title. */
private val BAR = 56.dp

/** Between the title and the menu. */
private val GAP = 8.dp
