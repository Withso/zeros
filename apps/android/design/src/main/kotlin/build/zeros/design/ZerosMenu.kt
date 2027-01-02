package build.zeros.design

import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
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
import androidx.compose.foundation.layout.Column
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
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.BiasAbsoluteAlignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreInterceptKeyBeforeSoftKeyboard
import androidx.compose.ui.input.key.type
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
 * Google's expressive menu in our colors, over the whole screen: at its [anchor], or below the top bar without one. It
 * shows one [page] at a time and is closed without one. A tap beside it closes it, and Back leads to the [parent] of the
 * page. It isn't a window of its own, so the keyboard stays open, and the screen takes what lies behind out of reach
 * while it is open. Back closes the menu before the keyboard. Up to Android 12 only a field can see to that, with
 * [zerosMenuGetsBack].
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
    anchor: ZerosMenuAnchor? = null,
    /** Whether a page has checks. Their place then stays free in every row, so nothing moves when one comes. */
    hasChecks: (T) -> Boolean = { true },
    content: @Composable ColumnScope.(T) -> Unit,
) {
    val isOpen = page != null
    // While the menu closes, its last page stays.
    var last by remember { mutableStateOf(page) }
    if (page != null) last = page
    val shown = last

    if (isOpen) Box(Modifier.fillMaxSize().pointerInput(onPage) { detectTapGestures { onPage(null) } })
    if (anchor != null) {
        // The place is known only once the menu has its size. Until then it is still invisible.
        val spot = anchor.spot
        MenuPlace(anchor) {
            MenuLayers(
                isOpen = isOpen,
                page = shown,
                parent = parent,
                corner = BiasAbsoluteAlignment(if (spot.isAtEnd) 1f else -1f, if (spot.isAbove) 1f else -1f),
                onPage = onPage,
            ) { Card(name(it), hasChecks(it), 288.dp) { content(it) } }
        }
    } else {
        val isAtRight = (side == Alignment.End) == (LocalLayoutDirection.current == LayoutDirection.Ltr)
        Box(
            Modifier
                .fillMaxSize()
                .windowInsetsPadding(WindowInsets.systemBars.only(WindowInsetsSides.Vertical))
                .padding(start = 12.dp, top = 52.dp, end = 12.dp, bottom = 12.dp),
            contentAlignment = if (side == Alignment.End) Alignment.TopEnd else Alignment.TopStart,
        ) {
            MenuLayers(
                isOpen = isOpen,
                page = shown,
                parent = parent,
                corner = BiasAbsoluteAlignment(if (isAtRight) 1f else -1f, -1f),
                onPage = onPage,
            ) { Card(name(it), hasChecks(it), 280.dp) { content(it) } }
        }
    }
}

/**
 * Up to Android 12 the keyboard gets Back from the field that has the cursor, and closes. While a [ZerosMenu] [isOpen],
 * this field gives it to the menu instead. Later versions of Android never ask a field.
 */
@Composable
public fun Modifier.zerosMenuGetsBack(isOpen: () -> Boolean): Modifier {
    val back = LocalOnBackPressedDispatcherOwner.current?.onBackPressedDispatcher ?: return this
    return onPreInterceptKeyBeforeSoftKeyboard { event ->
        val isForMenu = event.key == Key.Back && isOpen()
        if (isForMenu && event.type == KeyEventType.KeyUp) back.onBackPressed()
        isForMenu
    }
}

/** The page that is open and, while a finger swipes back, its parent below it. They share the [corner] at the button. */
@Composable
private fun <T : Any> MenuLayers(
    isOpen: Boolean,
    page: T?,
    parent: (T) -> T?,
    corner: BiasAbsoluteAlignment,
    onPage: (T?) -> Unit,
    content: @Composable (T) -> Unit,
) {
    val origin = TransformOrigin((corner.horizontalBias + 1f) / 2f, (corner.verticalBias + 1f) / 2f)
    AnimatedVisibility(
        visible = isOpen,
        enter = fadeIn(tween(IN)) + scaleIn(tween(IN), initialScale = .92f, transformOrigin = origin),
        exit = fadeOut(tween(OUT)),
    ) {
        if (page == null) return@AnimatedVisibility
        val behind = parent(page)
        BackLayers(
            current = page,
            behind = behind,
            isEnabled = isOpen,
            onBack = { onPage(behind) },
            front = { swipe -> menuInFront(swipe, origin, hasParent = behind != null) },
            alignment = corner,
            isOverKeyboard = true,
            content = content,
        )
    }
}

/** As wide as its longest name. */
@Composable
private fun Card(
    name: String,
    hasChecks: Boolean,
    maxWidth: Dp,
    content: @Composable ColumnScope.() -> Unit,
) {
    Box(
        Modifier
            .semantics { paneTitle = name }
            .dropShadow(CardShape, Shadow(28.dp, Color.Black, offset = DpOffset(0.dp, 8.dp), alpha = .45f))
            .widthIn(200.dp, maxWidth)
            .width(IntrinsicSize.Max),
        propagateMinConstraints = true,
    ) {
        // Google spreads the rows to 48 each. They are 44 high here, and as wide as the menu.
        CompositionLocalProvider(
            LocalMinimumInteractiveComponentSize provides Dp.Unspecified,
            LocalHasChecks provides hasChecks,
        ) {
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

    /** On or off by itself, with a check or, if it [isDrawn], a small switch at the end. */
    public data class Switch(
        val isOn: Boolean,
        val isDrawn: Boolean = false,
    ) : ZerosMenuRole
}

/**
 * [content] stands before the text, a [note] below it in small letters and a [value] at the end. The place of the check
 * stays free in every other row of a page that has checks. A row that [isDanger] is red.
 */
@Composable
public fun ZerosMenuItem(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    @DrawableRes icon: Int? = null,
    role: ZerosMenuRole = ZerosMenuRole.Action,
    isEnabled: Boolean = true,
    note: String? = null,
    value: String? = null,
    isDanger: Boolean = false,
    wrap: Boolean = false,
    content: (@Composable () -> Unit)? =
        icon?.let { { MenuIcon(it, menuColor(isEnabled, isDanger, ZerosColors.fg2)) } },
) {
    val color = menuColor(isEnabled, isDanger, ZerosColors.fg1)
    val isChecked =
        when (role) {
            is ZerosMenuRole.Choice -> role.isChosen
            is ZerosMenuRole.Switch -> role.isOn && !role.isDrawn
            ZerosMenuRole.Action, ZerosMenuRole.Opens -> false
        }
    MenuRow(
        text = text,
        onClick = onClick,
        modifier = modifier,
        style = ZerosType.body,
        color = color,
        role = role,
        isChecked = isChecked,
        isEnabled = isEnabled,
        note = note,
        value = value,
        wrap = wrap,
        start = content,
        end =
            when {
                role is ZerosMenuRole.Switch && role.isDrawn -> {
                    { SwitchPicture(role.isOn, isEnabled) }
                }

                isChecked -> {
                    { MenuIcon(R.drawable.ic_check, color) }
                }

                role == ZerosMenuRole.Opens -> {
                    { MenuIcon(R.drawable.ic_chevron_right, ZerosColors.fg3) }
                }

                // A value stands at the end itself.
                LocalHasChecks.current && value == null -> {
                    { Spacer(Modifier.size(18.dp)) }
                }

                else -> {
                    null
                }
            },
    )
}

private fun menuColor(
    isEnabled: Boolean,
    isDanger: Boolean,
    normal: Color,
): Color =
    when {
        !isEnabled -> ZerosColors.bg5
        isDanger -> ZerosColors.redText
        else -> normal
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
    note: String? = null,
    value: String? = null,
    wrap: Boolean = false,
    start: (@Composable () -> Unit)? = null,
    end: (@Composable () -> Unit)? = null,
) {
    val multiline = wrap || LocalDensity.current.fontScale >= 1.5f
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
                    this.text = AnnotatedString(listOfNotNull(text, note, value).joinToString())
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
                .then(if (multiline) Modifier else Modifier.height(if (note == null) 42.dp else 52.dp)),
        enabled = isEnabled,
        colors =
            MenuDefaults.selectableItemColors(
                containerColor = Color.Transparent,
                disabledContainerColor = Color.Transparent,
                selectedContainerColor = ZerosColors.border2,
            ),
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = if (multiline) 8.dp else 0.dp),
        interactionSource = touches,
        text = {
            Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                start?.invoke()
                val lines = if (multiline) Int.MAX_VALUE else 1
                Column(Modifier.weight(1f)) {
                    Text(text, color = color, overflow = TextOverflow.Ellipsis, maxLines = lines, style = style)
                    if (note != null) {
                        Text(
                            note,
                            color = ZerosColors.fg3,
                            overflow = TextOverflow.Ellipsis,
                            maxLines = lines,
                            style = ZerosType.note,
                        )
                    }
                }
                if (value != null) Text(value, color = ZerosColors.fg3, maxLines = 1, style = ZerosType.small)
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
            is ZerosMenuRole.Switch -> if (isDrawn) Role.Switch else Role.Checkbox
        }

@Composable
private fun MenuIcon(
    @DrawableRes icon: Int,
    color: Color,
) {
    Icon(painterResource(icon), null, Modifier.size(18.dp), color)
}

/** Whether the rows of this page keep the place of a check free. */
private val LocalHasChecks = compositionLocalOf { true }

private val CardShape = RoundedCornerShape(20.dp)
private val RowShape = RoundedCornerShape(16.dp)
private const val IN = 120
private const val OUT = 75
