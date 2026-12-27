package build.zeros.session.above

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.os.Build
import android.view.WindowManager
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicSecureTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentDataType
import androidx.compose.ui.autofill.FillableData
import androidx.compose.ui.autofill.createFromText
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDataType
import androidx.compose.ui.semantics.editableText
import androidx.compose.ui.semantics.fillableData
import androidx.compose.ui.semantics.hintText
import androidx.compose.ui.semantics.inputText
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.sensitiveContent
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.design.ZerosColors
import build.zeros.session.R

/** For a value that nobody else may see: dots, and an eye that shows it. */
@Composable
internal fun SecretField(
    state: TextFieldState,
    /** What it is for. */
    label: String,
    onFocus: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    var isShown by remember { mutableStateOf(false) }
    val touches = remember { MutableInteractionSource() }
    val isFocused by touches.collectIsFocusedAsState()
    val tellFocus by rememberUpdatedState(onFocus)
    LaunchedEffect(isFocused) { tellFocus(isFocused) }
    DisposableEffect(Unit) { onDispose { tellFocus(false) } }
    if (isShown) KeepOutOfRecents()
    BasicSecureTextField(
        state = state,
        modifier =
            modifier.sensitiveContent(isShown).keptFromAutofill().semantics {
                hintText = label
                // Compose tells a screen reader the value itself, dots or not.
                if (!isShown) editableText = AnnotatedString("•".repeat(state.text.length))
            },
        textStyle = AboveType.choice.copy(color = ZerosColors.fg1),
        keyboardOptions =
            KeyboardOptions(
                autoCorrectEnabled = false,
                keyboardType = KeyboardType.Password,
                imeAction = ImeAction.Done,
            ),
        interactionSource = touches,
        cursorBrush = SolidColor(ZerosColors.accent),
        decorator = { field ->
            FieldGround(isFocused, end = 6.dp) {
                Box(Modifier.weight(1f)) {
                    if (state.text.isEmpty()) FieldHint(stringResource(R.string.above_secret_hint))
                    field()
                }
                PlainIconButton(
                    if (isShown) R.drawable.ic_above_secret_hide else R.drawable.ic_above_secret_show,
                    stringResource(if (isShown) R.string.above_secret_hide else R.string.above_secret_show),
                    { isShown = !isShown },
                    width = 32.dp,
                    height = 24.dp,
                    size = 18.dp,
                )
            }
        },
        textObfuscationMode = if (isShown) TextObfuscationMode.Visible else TextObfuscationMode.Hidden,
    )
}

/** The place of a field in a card. */
@Composable
internal fun FieldGround(
    isFocused: Boolean,
    modifier: Modifier = Modifier,
    end: Dp = 12.dp,
    content: @Composable RowScope.() -> Unit,
) {
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = 40.dp)
            .clip(FieldShape)
            .background(ZerosColors.bg1)
            .border(1.dp, if (isFocused) ZerosColors.border4 else ZerosColors.border3, FieldShape)
            .padding(start = 13.dp, top = 10.dp, end = end + 1.dp, bottom = 10.dp),
        Arrangement.spacedBy(8.dp),
        Alignment.CenterVertically,
        content,
    )
}

/** What stands in an empty field. */
@Composable
internal fun FieldHint(text: String) {
    Text(text, color = ZerosColors.fg3, style = AboveType.choice)
}

/** Neither gives the value to the app that keeps passwords nor has that app offer to keep it. */
private fun Modifier.keptFromAutofill(): Modifier =
    semantics {
        contentDataType = ContentDataType.None
        inputText = AnnotatedString("")
        FillableData.createFromText("")?.let { fillableData = it }
    }

/** The phone takes a picture of an app for the list of open ones when somebody leaves it. */
@Composable
private fun KeepOutOfRecents() {
    val activity = LocalContext.current.activity ?: return
    DisposableEffect(activity) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            activity.setRecentsScreenshotEnabled(false)
            onDispose { activity.setRecentsScreenshotEnabled(true) }
        } else {
            activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            onDispose { activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE) }
        }
    }
}

private val Context.activity: Activity?
    get() = generateSequence(this) { (it as? ContextWrapper)?.baseContext }.filterIsInstance<Activity>().firstOrNull()

private val FieldShape = RoundedCornerShape(12.dp)
