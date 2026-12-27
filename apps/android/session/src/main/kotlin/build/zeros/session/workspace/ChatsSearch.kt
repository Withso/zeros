package build.zeros.session.workspace

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import build.zeros.core.home.Connection
import build.zeros.core.rooms.RoomSearchState
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosTextField
import build.zeros.design.ZerosType
import build.zeros.session.R
import build.zeros.design.R as DesignR

/** The field above the chats, a little lower than the one of Home. */
@Composable
internal fun ChatsField(
    query: TextFieldState,
    modifier: Modifier = Modifier,
) {
    val focus = LocalFocusManager.current
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = 44.dp)
            .clip(CircleShape)
            .background(ZerosColors.bg2)
            .border(1.dp, ZerosColors.composerBorder, CircleShape),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            painterResource(DesignR.drawable.ic_search),
            contentDescription = null,
            modifier = Modifier.padding(start = 14.dp, end = 10.dp).size(18.dp),
            tint = ZerosColors.fg2,
        )
        ZerosTextField(
            query,
            stringResource(R.string.workspace_chats_field),
            Modifier.weight(1f).heightIn(min = 44.dp),
            // The answers are there already.
            onImeAction = { focus.clearFocus() },
        )
        if (query.text.isNotEmpty()) {
            ZerosIconButton(
                DesignR.drawable.ic_clear,
                stringResource(R.string.workspace_chats_clear),
                { query.clearText() },
                Modifier.size(width = 48.dp, height = 44.dp),
                size = 18.dp,
                color = ZerosColors.fg2,
            )
        }
    }
}

@Composable
internal fun NothingFound(words: String) {
    Column(
        Modifier.fillMaxWidth().padding(start = 40.dp, top = 56.dp, end = 40.dp),
        Arrangement.spacedBy(16.dp),
        Alignment.CenterHorizontally,
    ) {
        Icon(painterResource(DesignR.drawable.ic_search), null, Modifier.size(24.dp), ZerosColors.fg3)
        Text(
            stringResource(R.string.workspace_chats_no_results, words),
            Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            ZerosColors.fg2,
            textAlign = TextAlign.Center,
            style = ZerosType.body,
        )
    }
}

/** Why there is nothing from the messages. The names above it are complete. */
@Composable
internal fun NotSearched(
    search: RoomSearchState,
    connection: Connection,
    onRetry: () -> Unit,
) {
    val isOffline = connection == Connection.Offline
    val text =
        when {
            search.isTooLarge -> R.string.workspace_chats_search_too_large
            isOffline -> R.string.workspace_chats_search_offline
            else -> R.string.workspace_chats_search_missed
        }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(start = 16.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            stringResource(text),
            Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite },
            ZerosColors.fg2,
            style = ZerosType.small,
        )
        if (!search.isTooLarge) {
            TextButton(
                onRetry,
                colors = ButtonDefaults.textButtonColors(contentColor = ZerosColors.fg1),
            ) { Text(stringResource(R.string.chat_try_again), style = ZerosType.smallLabel) }
        }
    }
}
