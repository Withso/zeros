package build.zeros.design

import androidx.annotation.DrawableRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenuGroup
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalMinimumInteractiveComponentSize
import androidx.compose.material3.MenuDefaults
import androidx.compose.material3.MenuGroupShapes
import androidx.compose.material3.MenuItemShapes
import androidx.compose.material3.SelectableDropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.focused
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.text
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp

/**
 * Google's expressive menu in our colors, under the button that opened it and over the whole screen. It shows one [page]
 * at a time and is closed without one. A tap beside it closes it, and Back leads to the [parent] of the page. It isn't a
 * window of its own, so the screen takes what lies behind out of reach while it is open.
 */
@Composable
public fun <T : Any> ZerosMenu(
    page: T?,
    /** Of one page, for a screen reader. */
    name: @Composable (T) -> String,
    /** The page to show next, or nothing to close the menu. */
    onPage: (T?) -> Unit,
    side: Alignment.Horizontal = Alignment.End,
    parent: (T) -> T? = { null },
    content: @Composable ColumnScope.(T) -> Unit,
) {
    val isOpen = page != null
    // While the menu closes, its last page stays.
    var last by remember { mutableStateOf(page) }
    if (page != null) last = page
    val shown = last
    val vertical = WindowInsets.systemBars.only(WindowInsetsSides.Vertical)
    val corner = if (side == Alignment.End) Alignment.TopEnd else Alignment.TopStart
    val isAtRight = (side == Alignment.End) == (LocalLayoutDirection.current == LayoutDirection.Ltr)
    val origin = TransformOrigin(if (isAtRight) 1f else 0f, 0f)

    if (isOpen) Box(Modifier.fillMaxSize().pointerInput(onPage) { detectTapGestures { onPage(null) } })
    Box(
        Modifier
            .fillMaxSize()
            .windowInsetsPadding(vertical)
            .padding(start = 12.dp, top = 52.dp, end = 12.dp, bottom = 12.dp),
        contentAlignment = corner,
    ) {
        AnimatedVisibility(
            visible = isOpen,
            enter = fadeIn(tween(IN)) + scaleIn(tween(IN), initialScale = .92f, transformOrigin = origin),
            exit = fadeOut(tween(OUT)),
        ) {
            if (shown == null) return@AnimatedVisibility
            val behind = parent(shown)
            BackLayers(
                current = shown,
                behind = behind,
                isEnabled = isOpen,
                onBack = { onPage(behind) },
                front = { swipe -> menuInFront(swipe, origin, hasParent = behind != null) },
                alignment = corner,
            ) { Card(name(it)) { content(it) } }
        }
    }
}

/** As wide as its longest name. */
@Composable
private fun Card(
    name: String,
    content: @Composable ColumnScope.() -> Unit,
) {
    Box(
        Modifier
            .semantics { paneTitle = name }
            .dropShadow(CardShape, Shadow(28.dp, Color.Black, offset = DpOffset(0.dp, 8.dp), alpha = .45f))
            .widthIn(200.dp, 280.dp)
            .width(IntrinsicSize.Max),
        propagateMinConstraints = true,
    ) {
        // Google spreads the rows to 48 each. They are 44 high here, and as wide as the menu.
        CompositionLocalProvider(LocalMinimumInteractiveComponentSize provides Dp.Unspecified) {
            DropdownMenuGroup(
                shapes = MenuGroupShapes(CardShape, CardShape),
                modifier = Modifier.verticalScroll(rememberScrollState()),
                containerColor = ZerosColors.bg2,
                tonalElevation = 0.dp,
                shadowElevation = 0.dp,
                border = BorderStroke(1.dp, ZerosColors.border2),
                contentPadding = PaddingValues(horizontal = 1.dp, vertical = 5.dp),
                content = content,
            )
        }
    }
}

/** The first menu shrinks towards the button that opened it. The others move aside, so their parent can be read. */
private fun Modifier.menuInFront(
    swipe: BackSwipe<*>,
    origin: TransformOrigin,
    hasParent: Boolean,
): Modifier =
    graphicsLayer {
        val scale = 1f - (if (hasParent) .1f else .2f) * swipe.progress
        scaleX = scale
        scaleY = scale
        transformOrigin = origin
        if (hasParent) translationX = size.width * (origin.pivotFractionX - .5f) * swipe.progress
        alpha = 1f - swipe.fade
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

/** [content] stands before the text. The place at the end stays free in every row, so nothing moves when a check comes. */
@Composable
public fun ZerosMenuItem(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    @DrawableRes icon: Int? = null,
    role: ZerosMenuRole = ZerosMenuRole.Action,
    isEnabled: Boolean = true,
    content: (@Composable () -> Unit)? =
        icon?.let { { MenuIcon(it, if (isEnabled) ZerosColors.fg2 else ZerosColors.bg5) } },
) {
    val color = if (isEnabled) ZerosColors.fg1 else ZerosColors.bg5
    val isChecked = (role as? ZerosMenuRole.Choice)?.isChosen ?: (role as? ZerosMenuRole.Switch)?.isOn ?: false
    MenuRow(
        text = text,
        onClick = onClick,
        modifier = modifier,
        style = ZerosType.body,
        color = color,
        role = role,
        isChecked = isChecked,
        isEnabled = isEnabled,
        start = content,
    ) {
        when {
            isChecked -> MenuIcon(R.drawable.ic_check, color)
            role == ZerosMenuRole.Opens -> MenuIcon(R.drawable.ic_chevron_right, ZerosColors.fg3)
            else -> Spacer(Modifier.size(18.dp))
        }
    }
}

/** Leads back to the menu that opened this one. */
@Composable
public fun ZerosMenuBack(
    text: String,
    label: String,
    onClick: () -> Unit,
) {
    MenuRow(
        text = text,
        onClick = onClick,
        style = ZerosType.label,
        label = label,
        start = { MenuIcon(R.drawable.ic_back, ZerosColors.fg1) },
    )
    ZerosMenuLine()
}

@Composable
public fun ZerosMenuLabel(text: String) {
    Text(
        text,
        Modifier.padding(start = 16.dp, top = 8.dp, end = 16.dp, bottom = 4.dp).semantics { heading() },
        ZerosColors.fg3,
        style = ZerosType.caption,
    )
}

@Composable
public fun ZerosMenuLine() {
    HorizontalDivider(Modifier.padding(horizontal = 16.dp, vertical = 4.dp), 1.dp, ZerosColors.bg4)
}

@Composable
private fun MenuRow(
    text: String,
    onClick: () -> Unit,
    style: TextStyle,
    modifier: Modifier = Modifier,
    color: Color = ZerosColors.fg1,
    role: ZerosMenuRole = ZerosMenuRole.Action,
    isChecked: Boolean = false,
    isEnabled: Boolean = true,
    /** What a tap does, for a screen reader. */
    label: String? = null,
    start: (@Composable () -> Unit)? = null,
    end: (@Composable () -> Unit)? = null,
) {
    val isLarge = LocalDensity.current.fontScale >= 1.5f
    val touches = remember { MutableInteractionSource() }
    val isFocused by touches.collectIsFocusedAsState()
    SelectableDropdownMenuItem(
        selected = isChecked,
        onClick = onClick,
        shapes = MenuItemShapes(RowShape, RowShape),
        modifier =
            modifier
                // Google's rows all say that they are selected or not, but most of these lead somewhere or do something.
                .clearAndSetSemantics {
                    this.text = AnnotatedString(text)
                    this.role = role.spoken
                    if (role is ZerosMenuRole.Choice) selected = role.isChosen
                    if (role is ZerosMenuRole.Switch) toggleableState = ToggleableState(role.isOn)
                    if (isEnabled) focused = isFocused else disabled()
                    onClick(label) {
                        if (isEnabled) onClick()
                        isEnabled
                    }
                }
                // Two chosen rows stay two shapes.
                .padding(vertical = 1.dp)
                .then(if (isLarge) Modifier else Modifier.height(42.dp)),
        enabled = isEnabled,
        colors =
            MenuDefaults.selectableItemColors(
                containerColor = Color.Transparent,
                disabledContainerColor = Color.Transparent,
                selectedContainerColor = ZerosColors.border2,
            ),
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = if (isLarge) 8.dp else 0.dp),
        interactionSource = touches,
        text = {
            Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                start?.invoke()
                Text(
                    text,
                    Modifier.weight(1f),
                    color,
                    overflow = TextOverflow.Ellipsis,
                    maxLines = if (isLarge) Int.MAX_VALUE else 1,
                    style = style,
                )
                end?.invoke()
            }
        },
    )
}

private val ZerosMenuRole.spoken: Role
    get() =
        when (this) {
            ZerosMenuRole.Action, ZerosMenuRole.Opens -> Role.Button
            is ZerosMenuRole.Choice -> Role.RadioButton
            is ZerosMenuRole.Switch -> Role.Checkbox
        }

@Composable
private fun MenuIcon(
    @DrawableRes icon: Int,
    color: Color,
) {
    Icon(painterResource(icon), null, Modifier.size(18.dp), color)
}

private val CardShape = RoundedCornerShape(20.dp)
private val RowShape = RoundedCornerShape(16.dp)
private const val IN = 120
private const val OUT = 75
