package build.zeros.composer.over

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.layout.layout
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.offset
import build.zeros.composer.R
import build.zeros.core.composer.TileContent
import build.zeros.design.ZerosButton
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosFieldBox
import build.zeros.design.ZerosSheet
import build.zeros.design.ZerosTextField
import build.zeros.design.ZerosType
import build.zeros.design.R as DesignR

/** The chats whose words can go along with a message. */
public data class AddableChats(
    val groups: List<Group> = emptyList(),
    /** Looks for chats with these words in their names. Called for every letter. */
    val onSearch: (String) -> Unit = {},
) {
    public data class Group(
        /** "This workspace", or the name of another one. */
        val name: String,
        val chats: List<Chat>,
    )

    public data class Chat(
        val content: TileContent.Chat,
        /** "2 hours ago" */
        val time: String,
    )
}

/** One or several chats go into the field as tiles. */
@Composable
internal fun AddChatSheet(
    isOpen: Boolean,
    chats: AddableChats,
    onAdd: (List<TileContent.Chat>) -> Unit,
    onClose: () -> Unit,
) {
    var chosen by remember(isOpen) { mutableStateOf(emptyList<TileContent.Chat>()) }
    var raises by rememberSaveable { mutableIntStateOf(0) }
    val search = remember(isOpen) { TextFieldState() }
    LaunchedEffect(search, chats.onSearch) { if (isOpen) snapshotFlow { "${search.text}" }.collect(chats.onSearch) }
    ZerosSheet(
        shown = Unit.takeIf { isOpen },
        title = { getString(R.string.composer_chats_title) },
        onClose = onClose,
        opensAt = OPENS_AT,
        raises = raises,
        foot = {
            Box(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) {
                ZerosButton(
                    text =
                        pluralStringResource(
                            R.plurals.composer_chats_add,
                            maxOf(chosen.size, 1),
                            maxOf(chosen.size, 1),
                        ),
                    onClick = { onAdd(chosen) },
                    isEnabled = chosen.isNotEmpty(),
                    height = 40.dp,
                )
            }
        },
    ) {
        item { SearchField(search) { raises++ } }
        for ((index, group) in chats.groups.withIndex()) {
            item(key = "group $index ${group.name}") {
                Text(
                    group.name,
                    Modifier.padding(vertical = 8.dp).semantics { heading() },
                    ZerosColors.fg2,
                    style = ZerosType.smallLabel,
                )
            }
            items(group.chats, key = { "${it.content.workspaceId}/${it.content.chatId}" }) { chat ->
                val isChosen = chat.content in chosen
                ChatRow(chat, isChosen) { chosen = if (isChosen) chosen - chat.content else chosen + chat.content }
            }
        }
    }
}

@Composable
private fun SearchField(
    state: TextFieldState,
    onFocus: () -> Unit,
) {
    ZerosFieldBox(Modifier.widerBy(4.dp).padding(bottom = 6.dp).fillMaxWidth(), height = 44.dp) {
        Row(
            Modifier.padding(horizontal = 14.dp),
            Arrangement.spacedBy(10.dp),
            Alignment.CenterVertically,
        ) {
            Icon(painterResource(DesignR.drawable.ic_search), null, Modifier.size(18.dp), ZerosColors.fg2)
            ZerosTextField(
                state,
                stringResource(R.string.composer_chats_search),
                Modifier.weight(1f).onFocusChanged { if (it.isFocused) onFocus() },
            )
        }
    }
}

/** The field comes closer to the edges of the sheet and to its title than the rows. */
private fun Modifier.widerBy(side: Dp): Modifier =
    layout { measurable, constraints ->
        val more = side.roundToPx()
        val part = measurable.measure(constraints.offset(horizontal = 2 * more))
        layout(part.width - 2 * more, part.height - more) { part.place(-more, -more) }
    }

@Composable
private fun ChatRow(
    chat: AddableChats.Chat,
    isChosen: Boolean,
    onToggle: () -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .toggleable(isChosen, role = Role.Checkbox) { onToggle() }
            .heightIn(min = 56.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        Tick(isChosen)
        Column(Modifier.weight(1f)) {
            Text(
                chat.content.title,
                color = ZerosColors.fg1,
                overflow = TextOverflow.Ellipsis,
                maxLines = 1,
                style = ZerosType.body,
            )
            Text(chat.time, color = ZerosColors.fg3, maxLines = 1, style = ZerosType.small)
        }
    }
}

/** Google's checkbox in our colors, as in the agent's questions. */
@Composable
private fun Tick(isOn: Boolean) {
    val shape = RoundedCornerShape(3.dp)
    Box(
        Modifier
            .padding(horizontal = 1.dp)
            .size(18.dp)
            .then(
                if (isOn) {
                    Modifier.background(ZerosColors.fg1, shape)
                } else {
                    Modifier.border(2.dp, ZerosColors.fg3, shape)
                },
            ),
        Alignment.Center,
    ) {
        if (isOn) {
            Icon(painterResource(DesignR.drawable.ic_check), null, Modifier.size(14.dp), ZerosColors.primaryButtonFg)
        }
    }
}

/** Five chats and the button. */
private const val OPENS_AT = 560f / 892
