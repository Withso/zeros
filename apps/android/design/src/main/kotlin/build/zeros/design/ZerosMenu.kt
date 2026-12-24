package build.zeros.design

import androidx.annotation.DrawableRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp

/**
 * A menu under the button that opened it, over the whole screen, which shows one [page] at a time and is closed without
 * one. A tap beside it closes it. The screen handles Back and takes what lies behind out of reach while it is open.
 */
@Composable
public fun <T : Any> ZerosMenu(
    page: T?,
    name: String,
    onClose: () -> Unit,
    side: Alignment.Horizontal = Alignment.End,
    width: Dp = 284.dp,
    content: @Composable ColumnScope.(T) -> Unit,
) {
    val isOpen = page != null
    // While the menu closes, its last page stays.
    var last by remember { mutableStateOf(page) }
    if (page != null) last = page
    val shown = last
    val vertical = WindowInsets.systemBars.only(WindowInsetsSides.Vertical)

    if (isOpen) Box(Modifier.fillMaxSize().pointerInput(onClose) { detectTapGestures { onClose() } })
    Box(
        Modifier
            .fillMaxSize()
            .windowInsetsPadding(vertical)
            .padding(start = 12.dp, top = 60.dp, end = 12.dp, bottom = 12.dp),
        contentAlignment = if (side == Alignment.End) Alignment.TopEnd else Alignment.TopStart,
    ) {
        AnimatedVisibility(
            visible = isOpen,
            enter =
                fadeIn(tween(IN)) +
                    scaleIn(
                        tween(IN),
                        initialScale = .92f,
                        transformOrigin = TransformOrigin(if (side == Alignment.End) 1f else 0f, 0f),
                    ),
            exit = fadeOut(tween(OUT)),
        ) {
            Column(
                Modifier
                    .width(width)
                    .dropShadow(Shape, Shadow(28.dp, Color.Black, offset = DpOffset(0.dp, 8.dp), alpha = .45f))
                    .clip(Shape)
                    .background(ZerosColors.bg2)
                    .border(1.dp, ZerosColors.border2, Shape)
                    .pointerInput(Unit) { detectTapGestures {} }
                    .verticalScroll(key(shown) { rememberScrollState() })
                    .padding(vertical = 8.dp)
                    .semantics { paneTitle = name },
            ) { if (shown != null) content(shown) }
        }
    }
}

/** What a tap on a row of a menu means. */
public sealed interface ZerosMenuRole {
    /** It does something. */
    public data object Action : ZerosMenuRole

    /** It opens the next menu. */
    public data object Opens : ZerosMenuRole

    /** One of several, of which exactly one is chosen. */
    public data class Choice(
        val isChosen: Boolean,
    ) : ZerosMenuRole

    /** On or off by itself. */
    public data class Switch(
        val isOn: Boolean,
    ) : ZerosMenuRole
}

/** [content] stands before the text. The place for the check stays free in every row, so nothing moves when it comes. */
@Composable
public fun ZerosMenuItem(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    @DrawableRes icon: Int? = null,
    role: ZerosMenuRole = ZerosMenuRole.Action,
    isEnabled: Boolean = true,
    content: @Composable () -> Unit = {
        if (icon != null) MenuIcon(icon, if (isEnabled) ZerosColors.fg2 else ZerosColors.bg5)
    },
) {
    val color = if (isEnabled) ZerosColors.fg1 else ZerosColors.bg5
    val tap =
        when (role) {
            is ZerosMenuRole.Choice -> {
                Modifier.selectable(
                    role.isChosen,
                    isEnabled,
                    Role.RadioButton,
                    onClick = onClick,
                )
            }

            is ZerosMenuRole.Switch -> {
                Modifier.toggleable(role.isOn, isEnabled, Role.Checkbox) { onClick() }
            }

            else -> {
                Modifier.clickable(isEnabled, role = Role.Button, onClick = onClick)
            }
        }
    Row(
        modifier
            .fillMaxWidth()
            .then(tap)
            .heightIn(min = 48.dp)
            .padding(start = 12.dp, top = 8.dp, end = 16.dp, bottom = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val isChecked = (role as? ZerosMenuRole.Choice)?.isChosen ?: (role as? ZerosMenuRole.Switch)?.isOn ?: false
        Box(Modifier.size(20.dp)) { if (isChecked) MenuIcon(R.drawable.ic_check, color) }
        content()
        Text(text, Modifier.weight(1f), color, style = ZerosType.body)
        if (role == ZerosMenuRole.Opens) MenuIcon(R.drawable.ic_chevron_right, ZerosColors.fg3, 18.dp)
    }
}

/** Leads back to the menu that opened this one. */
@Composable
public fun ZerosMenuBack(
    text: String,
    label: String,
    onClick: () -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(onClickLabel = label, role = Role.Button, onClick = onClick)
            .heightIn(min = 48.dp)
            .padding(start = 12.dp, end = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        MenuIcon(R.drawable.ic_back, ZerosColors.fg1)
        Text(text, color = ZerosColors.fg1, style = ZerosType.label)
    }
    ZerosMenuLine()
}

@Composable
public fun ZerosMenuLabel(text: String) {
    Text(
        text,
        Modifier.padding(start = 44.dp, top = 8.dp, end = 16.dp, bottom = 4.dp).semantics { heading() },
        ZerosColors.fg3,
        style = ZerosType.caption,
    )
}

@Composable
public fun ZerosMenuLine() {
    HorizontalDivider(Modifier.padding(vertical = 8.dp), 1.dp, ZerosColors.border2)
}

@Composable
private fun MenuIcon(
    @DrawableRes icon: Int,
    color: Color,
    size: Dp = 20.dp,
) {
    Icon(painterResource(icon), null, Modifier.size(size), color)
}

private val Shape = RoundedCornerShape(16.dp)
private const val IN = 120
private const val OUT = 75
