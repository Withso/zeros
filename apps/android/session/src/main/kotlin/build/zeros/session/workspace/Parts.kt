package build.zeros.session.workspace

import android.view.Gravity
import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import build.zeros.design.R as DesignR

/** A screen of its own over the session: Back, what it shows with a second line, and at most two buttons. */
@Composable
internal fun WorkspacePage(
    title: String,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    note: AnnotatedString? = null,
    buttons: @Composable RowScope.() -> Unit = {},
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(
        modifier
            .background(ZerosColors.bg1)
            .statusBarsPadding()
            .navigationBarsPadding()
            .semantics { paneTitle = title },
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ZerosIconButton(DesignR.drawable.ic_back, stringResource(R.string.session_back), onBack)
            Column(Modifier.weight(1f).padding(start = 2.dp).semantics(mergeDescendants = true) { heading() }) {
                OneLine(title, style = PageTitle)
                if (note != null) OneLine(note, color = ZerosColors.fg3, style = ZerosType.note)
            }
            buttons()
        }
        content()
    }
}

/** A row of a list or a sheet: [start] in its own column, the words, and what belongs at the end. */
@Composable
internal fun WorkspaceRow(
    text: String,
    modifier: Modifier = Modifier,
    note: String? = null,
    color: Color = ZerosColors.fg1,
    isChosen: Boolean = false,
    onClick: (() -> Unit)? = null,
    /** Only for a row that ends with a button of its own, whose empty rim reaches further out. */
    endPadding: Dp = 16.dp,
    start: (@Composable () -> Unit)? = null,
    caption: (@Composable () -> Unit)? = null,
    end: @Composable RowScope.() -> Unit = {},
) {
    val inset = if (isChosen) 8.dp else 0.dp
    Row(
        modifier
            .fillMaxWidth()
            .padding(horizontal = inset)
            .then(if (isChosen) Modifier.clip(ChosenShape).background(ZerosColors.border2) else Modifier)
            .then(if (onClick == null) Modifier else Modifier.clickable(role = Role.Button, onClick = onClick))
            .heightIn(min = if (note == null && caption == null) 48.dp else 56.dp)
            .padding(start = 16.dp - inset, top = 4.dp, end = endPadding - inset, bottom = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (start != null) Box(Modifier.width(20.dp), Alignment.Center) { start() }
        Column(Modifier.weight(1f)) {
            OneLine(text, color = color, style = ZerosType.body)
            if (note != null) OneLine(note, color = ZerosColors.fg3, style = ZerosType.small)
            caption?.invoke()
        }
        end()
    }
}

/** The name of a part of a page, with a quiet word at its end. */
@Composable
internal fun WorkspaceHeading(
    text: String,
    modifier: Modifier = Modifier,
    note: String? = null,
    content: @Composable () -> Unit = {},
) {
    Row(
        modifier.fillMaxWidth().heightIn(min = 36.dp).padding(horizontal = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text,
            Modifier.weight(1f).semantics { heading() },
            ZerosColors.fg2,
            style = ZerosType.smallLabel,
        )
        if (note != null) Text(note, color = ZerosColors.fg3, style = ZerosType.small)
        content()
    }
}

/** Rows with a border around them, as they stand in the chat and on the page of a pull request. */
@Composable
internal fun WorkspaceBox(
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(
        modifier
            .fillMaxWidth()
            .clip(BoxShape)
            .background(ZerosColors.bg3)
            .border(1.dp, ZerosColors.border2, BoxShape)
            .padding(1.dp),
        content = content,
    )
}

/** A row of [WorkspaceBox] that opens something. */
@Composable
internal fun WorkspaceBoxRow(
    text: AnnotatedString,
    @DrawableRes icon: Int,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    iconColor: Color = ZerosColors.fg2,
    content: @Composable RowScope.() -> Unit = {},
) {
    Row(
        modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = 44.dp)
            .padding(start = 12.dp, top = 4.dp, end = 10.dp, bottom = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(icon), null, Modifier.size(17.dp), iconColor)
        OneLine(text, Modifier.weight(1f), style = ZerosType.text)
        content()
        Opens(15.dp)
    }
}

@Composable
internal fun WorkspaceBoxLine() {
    HorizontalDivider(thickness = 1.dp, color = ZerosColors.border2)
}

/** The arrow of a row that opens something. */
@Composable
internal fun Opens(size: Dp = 16.dp) {
    Icon(painterResource(R.drawable.ic_workspace_unfold), null, Modifier.size(size), ZerosColors.fg3)
}

/** The main action at the bottom of a page. While [busy], it shows the loader and can't be pressed. */
@Composable
internal fun WorkspaceButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    @DrawableRes icon: Int? = null,
    isEnabled: Boolean = true,
    busy: Boolean = false,
    shape: Shape = CircleShape,
) {
    Button(
        onClick = onClick,
        modifier = modifier.heightIn(min = 40.dp),
        enabled = isEnabled && !busy,
        shape = shape,
        colors =
            ButtonDefaults.buttonColors(
                containerColor = ZerosColors.fg1,
                contentColor = ZerosColors.primaryButtonFg,
                disabledContainerColor = ZerosColors.selectedBg,
                disabledContentColor = ZerosColors.fg2,
            ),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
    ) {
        if (busy) {
            ZerosLoader(Modifier.padding(end = 8.dp))
        } else if (icon != null) {
            Icon(painterResource(icon), null, Modifier.padding(end = 8.dp).size(16.dp))
        }
        Text(text, style = ButtonText)
    }
}

/** A small question. Back and a tap beside it cancel it. */
@Composable
internal fun WorkspaceDialog(
    title: String,
    confirm: String,
    onConfirm: () -> Unit,
    onCancel: () -> Unit,
    canConfirm: Boolean = true,
    content: @Composable ColumnScope.() -> Unit,
) {
    val top = LocalWindowInfo.current.containerDpSize.height * DIALOG_TOP
    Dialog(onCancel, DialogProperties(usePlatformDefaultWidth = false)) {
        DialogPlace(top)
        Surface(
            Modifier.padding(horizontal = 32.dp).fillMaxWidth().semantics { paneTitle = title },
            shape = DialogShape,
            color = ZerosColors.bg3,
            border = BorderStroke(1.dp, ZerosColors.border2),
        ) {
            // The edge takes 1 on each side.
            Column(Modifier.padding(start = 25.dp, top = 23.dp, end = 25.dp, bottom = 15.dp)) {
                Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                    Text(title, Modifier.semantics { heading() }, ZerosColors.fg1, style = DialogTitle)
                    content()
                }
                Row(
                    // 14 to the eye: the buttons take 4 more above and below than they show.
                    Modifier.fillMaxWidth().padding(top = 10.dp),
                    Arrangement.spacedBy(8.dp, Alignment.End),
                    Alignment.CenterVertically,
                ) {
                    TextButton(
                        onCancel,
                        DialogButton,
                        colors = ButtonDefaults.textButtonColors(contentColor = ZerosColors.fg2),
                        contentPadding = PaddingValues(8.dp),
                    ) { Text(stringResource(R.string.workspace_cancel), style = ZerosType.smallLabel) }
                    Button(
                        onConfirm,
                        DialogButton,
                        enabled = canConfirm,
                        colors =
                            ButtonDefaults.buttonColors(
                                containerColor = ZerosColors.fg1,
                                contentColor = ZerosColors.primaryButtonFg,
                                disabledContainerColor = ZerosColors.selectedBg,
                                disabledContentColor = ZerosColors.fg3,
                            ),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
                    ) { Text(confirm, textAlign = TextAlign.Center, style = ZerosType.smallLabel) }
                }
            }
        }
    }
}

/** It stands above the middle, so it stays where it is when the keyboard comes. */
@Composable
private fun DialogPlace(
    /** Below the status bar. */
    top: Dp,
) {
    val window = (LocalView.current.parent as DialogWindowProvider).window
    val y = with(LocalDensity.current) { top.roundToPx() }
    SideEffect {
        window.setDimAmount(DIALOG_SHADE)
        window.setGravity(Gravity.TOP or Gravity.CENTER_HORIZONTAL)
        window.attributes = window.attributes.also { it.y = y }
    }
}

/** "+149 −105", in green and red. A number that isn't known is left out. */
internal fun changedLines(
    additions: Int?,
    deletions: Int?,
): AnnotatedString =
    buildAnnotatedString {
        if (additions != null) withStyle(SpanStyle(ZerosColors.greenText)) { append("+$additions") }
        if (additions != null && deletions != null) append(' ')
        if (deletions != null) withStyle(SpanStyle(ZerosColors.redText)) { append("−$deletions") }
    }

@Composable
internal fun ChangedLines(
    additions: Int?,
    deletions: Int?,
    modifier: Modifier = Modifier,
) {
    Text(changedLines(additions, deletions), modifier, maxLines = 1, style = Counts)
}

@Composable
internal fun OneLine(
    text: String,
    modifier: Modifier = Modifier,
    color: Color = ZerosColors.fg1,
    style: TextStyle = ZerosType.body,
) {
    OneLine(AnnotatedString(text.withShortWords()), modifier, color, style)
}

/** One line that is cut with "…", or as many as it takes with very large text. */
@Composable
internal fun OneLine(
    text: AnnotatedString,
    modifier: Modifier = Modifier,
    color: Color = ZerosColors.fg1,
    style: TextStyle = ZerosType.body,
) {
    Text(
        text,
        modifier,
        color,
        overflow = TextOverflow.Ellipsis,
        maxLines = if (isLargeType()) Int.MAX_VALUE else 1,
        style = style,
    )
}

/** Text so large that a line of a phone holds only a few words. */
@Composable
@ReadOnlyComposable
internal fun isLargeType(): Boolean = LocalDensity.current.fontScale >= 1.5f

private val PageTitle = ZerosType.body.copy(lineHeight = 22.sp, fontWeight = FontWeight.Medium)
private val ButtonText = ZerosType.text.copy(fontWeight = FontWeight.Medium)
private val DialogTitle = ZerosType.body.copy(fontSize = 17.sp, fontWeight = FontWeight.Medium)
private val Counts = ZerosType.part.copy(fontWeight = FontWeight.Normal, fontFeatureSettings = "tnum")
private val ChosenShape = RoundedCornerShape(16.dp)
private val BoxShape = RoundedCornerShape(16.dp)

/** Google makes every button at least 58 wide, which is more than a short word needs. */
private val DialogButton = Modifier.sizeIn(minWidth = 48.dp, minHeight = 40.dp)
private val DialogShape = RoundedCornerShape(28.dp)
private const val DIALOG_TOP = 192f / 892
private const val DIALOG_SHADE = .5f
