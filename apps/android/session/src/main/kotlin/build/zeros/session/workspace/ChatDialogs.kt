package build.zeros.session.workspace

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.WorkspaceRooms
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

/** Asks for a new name. The old one is selected, so the first letter replaces it. */
@Composable
public fun RenameDialog(
    room: Room,
    onRename: (String) -> Unit,
    onCancel: () -> Unit,
) {
    val old = room.title.orEmpty()
    val name = rememberTextFieldState(old, TextRange(0, old.length))
    val next = name.text.trim().toString()
    val canSave = next.isNotEmpty() && next != old
    WorkspaceDialog(
        title = stringResource(R.string.workspace_chat_rename_title),
        confirm = stringResource(R.string.chat_text_save),
        onConfirm = { onRename(next) },
        onCancel = onCancel,
        canConfirm = canSave,
    ) {
        val focus = remember { FocusRequester() }
        val keyboard = LocalSoftwareKeyboardController.current
        val isInFront = LocalWindowInfo.current.isWindowFocused
        LaunchedEffect(isInFront) {
            focus.requestFocus()
            // Android opens no keyboard for a window that isn't in front yet.
            if (isInFront) keyboard?.show()
        }
        val label = stringResource(R.string.workspace_chat_name)
        BasicTextField(
            name,
            Modifier.fillMaxWidth().focusRequester(focus).semantics { contentDescription = label },
            inputTransformation = Shorten,
            textStyle = FieldText,
            keyboardOptions =
                KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Done),
            onKeyboardAction = { if (canSave) onRename(next) },
            lineLimits = TextFieldLineLimits.SingleLine,
            cursorBrush = SolidColor(ZerosColors.accent),
            decorator = { field ->
                Box(
                    Modifier
                        .heightIn(min = 40.dp)
                        .background(ZerosColors.bg1, FieldShape)
                        .border(1.dp, FieldBorder, FieldShape)
                        .padding(horizontal = 12.dp, vertical = 9.dp),
                    Alignment.CenterStart,
                ) { field() }
            },
        )
    }
}

/** Closing ends what the agent of [room] does, or deletes [unsent] messages, so it takes a yes. */
@Composable
public fun CloseQuestion(
    room: Room,
    onClose: () -> Unit,
    onCancel: () -> Unit,
    unsent: Int = 0,
) {
    if (unsent > 0) {
        WorkspaceDialog(
            title = pluralStringResource(R.plurals.workspace_chat_close_unsent, unsent, unsent),
            confirm = stringResource(R.string.workspace_chat_delete_and_close),
            onConfirm = onClose,
            onCancel = onCancel,
        ) {
            Text(stringResource(R.string.workspace_chat_only_here), color = ZerosColors.fg2, style = DialogText)
        }
        return
    }
    WorkspaceDialog(
        title = stringResource(R.string.workspace_chat_close_title),
        confirm = stringResource(R.string.workspace_chat_stop_and_close),
        onConfirm = onClose,
        onCancel = onCancel,
    ) {
        val title = room.title
        Text(
            if (title == null) {
                stringResource(R.string.workspace_chat_close_text_unnamed)
            } else {
                stringResource(R.string.workspace_chat_close_text, title).withShortWords()
            },
            color = ZerosColors.fg2,
            style = DialogText,
        )
    }
}

/** What is too long loses its end, and never half a character. */
private val Shorten =
    InputTransformation {
        val most = WorkspaceRooms.MAX_TITLE
        if (length > most) {
            val end = if (charAt(most - 1).isHighSurrogate()) most - 1 else most
            replace(end, length, "")
        }
    }

private val DialogText = ZerosType.text.copy(lineHeight = 22.sp)
private val FieldText = DialogText.copy(color = ZerosColors.fg1)
private val FieldShape = RoundedCornerShape(12.dp)
private val FieldBorder = Color(0xFF575757)
