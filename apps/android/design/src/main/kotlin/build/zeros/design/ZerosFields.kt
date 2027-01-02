package build.zeros.design

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** The round field at the bottom of the main screens, where the thumb is. */
@Composable
public fun ZerosFieldBox(
    modifier: Modifier = Modifier,
    height: Dp = 48.dp,
    content: @Composable RowScope.() -> Unit,
) {
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = height)
            .clip(FieldShape)
            .background(ZerosColors.bg2)
            .border(1.dp, ZerosColors.composerBorder, FieldShape),
        verticalAlignment = Alignment.CenterVertically,
        content = content,
    )
}

/** One line of text in a [ZerosFieldBox]. */
@Composable
public fun ZerosTextField(
    state: TextFieldState,
    placeholder: String,
    modifier: Modifier = Modifier,
    imeAction: ImeAction = ImeAction.Search,
    /** The person pressed the keyboard's own button for the action. */
    onImeAction: () -> Unit = {},
) {
    BasicTextField(
        state,
        modifier,
        textStyle = ZerosType.body.copy(color = ZerosColors.fg1),
        keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = imeAction),
        onKeyboardAction = { onImeAction() },
        lineLimits = TextFieldLineLimits.SingleLine,
        cursorBrush = SolidColor(ZerosColors.accent),
        decorator = { field ->
            Box(contentAlignment = Alignment.CenterStart) {
                if (state.text.isEmpty()) {
                    Text(
                        placeholder,
                        color = ZerosColors.fg3,
                        overflow = TextOverflow.Ellipsis,
                        maxLines = 1,
                        style = ZerosType.body,
                    )
                }
                field()
            }
        },
    )
}

/** One of several answers in a row, of which one is chosen. */
@Composable
public fun ZerosChip(
    text: String,
    isChosen: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    // The chip is lower than what a finger needs, so the space around it takes the tap too.
    Row(
        modifier
            .heightIn(min = 44.dp)
            .selectable(isChosen, role = Role.RadioButton, onClick = onClick)
            .padding(top = 4.dp, bottom = 8.dp),
        horizontalArrangement = Arrangement.Center,
    ) {
        Box(
            Modifier
                .heightIn(min = 32.dp)
                .clip(ChipShape)
                .background(if (isChosen) ZerosColors.selectedBg else Color.Transparent)
                .border(1.dp, if (isChosen) ZerosColors.selectedBg else ZerosColors.border2, ChipShape)
                .padding(horizontal = 12.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text,
                color = if (isChosen) ZerosColors.fg1 else ZerosColors.fg2,
                maxLines = 1,
                style = ZerosType.smallLabel,
            )
        }
    }
}

private val FieldShape = RoundedCornerShape(24.dp)
private val ChipShape = RoundedCornerShape(8.dp)
