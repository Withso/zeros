package build.zeros.session.above

import androidx.annotation.DrawableRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.CornerSize
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.shape.ZeroCornerSize
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonColors
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalMinimumInteractiveComponentSize
import androidx.compose.material3.RadioButton
import androidx.compose.material3.RadioButtonDefaults
import androidx.compose.material3.SplitButtonDefaults
import androidx.compose.material3.SplitButtonLayout
import androidx.compose.material3.SplitButtonShapes
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.State
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.isTraversalGroup
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.design.ZerosCard
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuAnchor
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosMenuLabel
import build.zeros.design.ZerosMenuLine
import build.zeros.design.ZerosMenuRole
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.design.zerosMenuButton
import build.zeros.design.zerosMenuClears
import build.zeros.session.R
import build.zeros.session.chat.LeftToRight
import build.zeros.session.chat.fadesOut
import kotlinx.coroutines.delay
import build.zeros.design.R as DesignR

// ---- the card

/** Where a card comes and goes. While it goes, it keeps what it showed last and takes no more taps. */
@Composable
internal fun <T : Any> AbovePlace(
    value: T?,
    modifier: Modifier = Modifier,
    content: @Composable (T) -> Unit,
) {
    var last by remember { mutableStateOf(value) }
    if (value != null) last = value
    AnimatedVisibility(
        visible = value != null,
        modifier = modifier,
        enter = fadeIn(tween(IN)) + expandVertically(tween(IN)),
        exit = fadeOut(tween(OUT)) + shrinkVertically(tween(OUT)),
    ) {
        Box(if (value == null) Modifier.ignoresTaps() else Modifier) { last?.let { content(it) } }
    }
}

/**
 * A card with a title. It is as wide as its place and keeps the space below it. Before it covers half of the screen, its
 * content scrolls and the [foot] stays, so the buttons are in sight. Where they would leave no room to read what they
 * are for, as with large type on a phone that lies on its side, they scroll along.
 */
@Composable
internal fun AboveCard(
    /** What the card is about. With another one it counts as a new card, see [StillGuard]. */
    key: Any?,
    modifier: Modifier = Modifier,
    /** What a screen reader says when the card comes. */
    announcement: String? = null,
    foot: (@Composable ColumnScope.() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val isLow = highestCard() < LOW * LocalDensity.current.fontScale
    val hasFoot = foot != null && !isLow
    CardSurface(key, modifier, announcement) {
        Column(
            Modifier
                .weight(1f, fill = false)
                .scrolls()
                .padding(start = 14.dp, top = 14.dp, end = 14.dp, bottom = if (hasFoot) 0.dp else 14.dp),
            Arrangement.spacedBy(10.dp),
        ) {
            content()
            if (!hasFoot) foot?.invoke(this)
        }
        if (foot != null && hasFoot) {
            Column(
                Modifier.padding(start = 14.dp, top = 10.dp, end = 14.dp, bottom = 14.dp),
                Arrangement.spacedBy(10.dp),
                content = foot,
            )
        }
    }
}

/** A low card made of [CardLine]s, which reach from edge to edge. */
@Composable
internal fun AboveLines(
    key: Any?,
    modifier: Modifier = Modifier,
    announcement: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    CardSurface(key, modifier, announcement) {
        Column(Modifier.weight(1f, fill = false).scrolls(), content = content)
    }
}

/** The lower edge fades as long as something follows below it. */
@Composable
private fun Modifier.scrolls(): Modifier {
    val place = rememberScrollState()
    return drawWithContent {
        drawContent()
        if (place.canScrollForward) {
            val top = size.height - 32.dp.toPx()
            val fade = listOf(ZerosColors.bg2.copy(alpha = 0f), ZerosColors.bg2)
            drawRect(Brush.verticalGradient(fade, top, size.height), Offset(0f, top))
        }
    }.verticalScroll(place)
}

/** How much of the screen a card may cover. Less where two of them can be high. */
internal val LocalCardShare = compositionLocalOf { HALF }

@Composable
@ReadOnlyComposable
private fun highestCard(): Dp = LocalWindowInfo.current.containerDpSize.height * LocalCardShare.current

/** What all cards stand on. Its [content] says itself how it stays below that share of the screen. */
@Composable
internal fun CardSurface(
    key: Any?,
    modifier: Modifier,
    announcement: String?,
    liftsRows: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    val anchor = remember { ZerosMenuAnchor() }
    val highest = highestCard()
    StillGuard(
        key,
        modifier
            .padding(bottom = 6.dp)
            .fillMaxWidth()
            .semantics {
                isTraversalGroup = true
                if (announcement != null) {
                    // The title is read when the card appears, and the live region when its words change.
                    paneTitle = announcement
                    liveRegion = LiveRegionMode.Polite
                }
            }.zerosMenuClears(anchor),
    ) {
        CompositionLocalProvider(LocalCardAnchor provides anchor) {
            // One point for the edge, so that nothing scrolls over it.
            if (liftsRows) {
                // The raised row passes over the edge of the card.
                Box(Modifier.heightIn(max = highest)) {
                    ZerosCard(Modifier.matchParentSize()) {}
                    Column(Modifier.fillMaxWidth().padding(1.dp), content = content)
                }
            } else {
                ZerosCard(Modifier.heightIn(max = highest), padding = 1.dp, content = content)
            }
        }
    }
}

/**
 * A card can appear under a finger that is on its way to something else. So in its first half second, and again when
 * its [key] changes, a tap does nothing. A screen reader isn't held up, for it reads before it presses.
 */
@Composable
internal fun StillGuard(
    key: Any?,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    var isStill by remember(key) { mutableStateOf(false) }
    LaunchedEffect(key) {
        delay(STILL)
        isStill = true
    }
    Box(modifier.then(if (isStill) Modifier else Modifier.ignoresTaps())) { content() }
}

/**
 * Something in [content] was tapped and nothing has come back yet. Until then it is paler and takes no more taps, and a
 * screen reader hears that its buttons are off.
 */
@Composable
internal fun OnItsWay(
    isOnItsWay: Boolean,
    content: @Composable (Modifier) -> Unit,
) {
    val look = if (isOnItsWay) Modifier.alpha(ON_ITS_WAY).ignoresTaps().semantics { disabled() } else Modifier
    CompositionLocalProvider(LocalIsOnItsWay provides isOnItsWay) { content(look) }
}

private val LocalIsOnItsWay = compositionLocalOf { false }

/** For all that can be tapped in a card, because its [OnItsWay] doesn't say it of what stands in it. */
@Composable
@ReadOnlyComposable
internal fun Modifier.offOnItsWay(): Modifier =
    if (LocalIsOnItsWay.current) this then Modifier.semantics { disabled() } else this

/** As a message that is on its way. */
internal const val ON_ITS_WAY = .8f

internal fun Modifier.ignoresTaps(): Modifier =
    pointerInput(Unit) {
        awaitPointerEventScope {
            while (true) awaitPointerEvent(PointerEventPass.Initial).changes.forEach { it.consume() }
        }
    }

/** The first line of an [AboveCard]. [content] is for something small beside it, such as "1 of 2". */
@Composable
internal fun CardTitle(
    text: String,
    modifier: Modifier = Modifier,
    @DrawableRes icon: Int? = null,
    color: Color = ZerosColors.fg1,
    note: String? = null,
    noteColor: Color = ZerosColors.fg3,
    noteStyle: TextStyle = ZerosType.small,
    onClose: (() -> Unit)? = null,
    closeLabel: String = stringResource(R.string.chat_text_close),
    /** The icon stands at the edge, for a card that is no more than its title. */
    isFlat: Boolean = false,
    /** In the middle where buttons stand beside it that are higher than the words. */
    align: Alignment.Vertical = Alignment.Top,
    content: (@Composable RowScope.() -> Unit)? = null,
) {
    // The words need the room then.
    val sign = icon.takeUnless { isLargeType() }
    val start =
        when {
            sign == null -> 2.dp
            isFlat -> 0.dp
            else -> 12.dp
        }
    Row(modifier.fillMaxWidth().padding(start = start), Arrangement.spacedBy(12.dp), align) {
        if (sign != null) {
            Box(Modifier.width(20.dp).height(with(LocalDensity.current) { 22.sp.toDp() }), Alignment.Center) {
                Icon(painterResource(sign), null, Modifier.size(17.dp), ZerosColors.fg2)
            }
        }
        Column(Modifier.weight(1f), Arrangement.spacedBy(4.dp)) {
            Text(text.withShortWords(), Modifier.semantics { heading() }, color, style = AboveType.title)
            if (note != null) Text(note.withShortWords(), color = noteColor, style = noteStyle)
        }
        content?.invoke(this)
        if (onClose != null) {
            // The cross stands nearer to the corner than anything else, and doesn't make the title higher.
            Box(Modifier.size(26.dp, 20.dp).wrapContentSize(Alignment.CenterStart, unbounded = true)) {
                PlainIconButton(
                    DesignR.drawable.ic_clear,
                    closeLabel,
                    onClose,
                    width = 32.dp,
                    height = 28.dp,
                    size = 18.dp,
                )
            }
        }
    }
}

/** Which words of a [CardLine] say that something is wrong. */
internal enum class RedPart { Title, Note }

/**
 * One thing in a low card: its [title], a [note] below it, and at most one button beside it. Words that are always the
 * same are never cut, so [titleLines] is only for a name or for what a person wrote. A long note unfolds with a tap.
 */
@Composable
internal fun CardLine(
    title: String,
    modifier: Modifier = Modifier,
    note: String? = null,
    red: RedPart? = null,
    isStrong: Boolean = red == RedPart.Title,
    titleLines: Int = Int.MAX_VALUE,
    noteLines: Int = 3,
    /** False where the whole line is one button. */
    canUnfold: Boolean = true,
    noteStyle: TextStyle = AboveType.note,
    @DrawableRes icon: Int? = null,
    iconColor: Color = if (red == RedPart.Note) ZerosColors.redText else ZerosColors.fg3,
    action: String? = null,
    actionSelected: Boolean? = null,
    onAction: () -> Unit = {},
    onClose: (() -> Unit)? = null,
    /** In place of the cross, 36 wide. */
    content: (@Composable () -> Unit)? = null,
) {
    val isLarge = isLargeType()
    val gap = if (icon == null) 8.dp else 12.dp
    val space =
        PaddingValues(
            start = if (icon == null) 16.dp else 14.dp,
            top = 6.dp,
            end =
                when {
                    onClose != null -> 2.dp
                    content != null -> 4.dp
                    else -> 10.dp
                },
            bottom = 6.dp,
        )
    val button = @Composable { if (action != null) LineButton(action, onAction, chosen = actionSelected) }
    Column(modifier.fillMaxWidth().heightIn(min = 56.dp).padding(space), Arrangement.Center) {
        Row(horizontalArrangement = Arrangement.spacedBy(gap), verticalAlignment = Alignment.CenterVertically) {
            if (icon != null) {
                Box(Modifier.width(18.dp), Alignment.Center) {
                    Icon(painterResource(icon), null, Modifier.size(17.dp), iconColor)
                }
            }
            Column(Modifier.weight(1f)) {
                Text(
                    title.withShortWords(),
                    color = if (red == RedPart.Title) ZerosColors.redText else ZerosColors.fg1,
                    overflow = TextOverflow.Ellipsis,
                    maxLines = titleLines,
                    style = if (isStrong) AboveType.strongLine else AboveType.line,
                )
                if (note != null) LineNote(note, noteLines, red == RedPart.Note, canUnfold, noteStyle)
            }
            if (!isLarge) button()
            if (onClose != null) {
                val label = stringResource(R.string.chat_text_close)
                PlainIconButton(DesignR.drawable.ic_clear, label, onClose, width = 38.dp, color = ZerosColors.fg3)
            }
            content?.invoke()
        }
        if (isLarge && action != null) Box(Modifier.padding(top = 8.dp, bottom = 4.dp)) { button() }
    }
}

@Composable
private fun LineNote(
    text: String,
    lines: Int,
    isRed: Boolean,
    canUnfold: Boolean,
    style: TextStyle,
) {
    var isUnfolded by rememberSaveable(text) { mutableStateOf(false) }
    var isCut by remember(text) { mutableStateOf(false) }
    val label = stringResource(if (isUnfolded) R.string.chat_show_less else R.string.above_show_all)
    val touch = Modifier.clickable(onClickLabel = label) { isUnfolded = !isUnfolded }
    Text(
        text.withShortWords(),
        if (canUnfold && (isCut || isUnfolded)) touch else Modifier,
        color = if (isRed) ZerosColors.redText else ZerosColors.fg3,
        overflow = TextOverflow.Ellipsis,
        maxLines = if (isUnfolded) Int.MAX_VALUE else lines,
        onTextLayout = { isCut = it.hasVisualOverflow },
        style = style,
    )
}

// ---- buttons

/** The white button, for what a person most likely wants. */
@Composable
internal fun MainButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    isEnabled: Boolean = true,
    /** After the word, such as the arrow of a page that opens outside the app. */
    @DrawableRes icon: Int? = null,
) {
    CardButton(text, onClick, modifier, mainColors(), isEnabled, icon)
}

/** The grey one beside it. */
@Composable
internal fun QuietButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    isEnabled: Boolean = true,
) {
    CardButton(text, onClick, modifier, quietColors(), isEnabled)
}

/** The small one at the end of a [CardLine]. */
@Composable
internal fun LineButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    isEnabled: Boolean = true,
    chosen: Boolean? = null,
) {
    val button = if (chosen == null) modifier else modifier.semantics { selected = chosen }
    AboveButton(
        onClick = onClick,
        modifier = button.heightIn(min = 36.dp),
        colors = if (chosen == true) mainColors() else buttonColors(ZerosColors.selectedBg, ZerosColors.fg1),
        isEnabled = isEnabled,
        space = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
    ) { Text(text, textAlign = TextAlign.Center, style = ZerosType.smallLabel) }
}

/**
 * Two buttons of the same width beside each other, or one under the other in large type, the white one on top. Each gets
 * the modifier that gives it its width.
 */
@Composable
internal fun TwoButtons(
    first: @Composable (Modifier) -> Unit,
    isFirstWhite: Boolean = false,
    second: @Composable (Modifier) -> Unit,
) {
    if (isLargeType()) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val (upper, lower) = if (isFirstWhite) first to second else second to first
            upper(Modifier.fillMaxWidth())
            lower(Modifier.fillMaxWidth())
        }
    } else {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            first(Modifier.weight(1f))
            second(Modifier.weight(1f))
        }
    }
}

/**
 * As [TwoButtons] with a [SplitButton] as the second one. Its words have less room than those of the other button, but
 * always as much as they need for one line.
 */
@Composable
internal fun ButtonAndSplit(
    first: @Composable (Modifier) -> Unit,
    split: @Composable (Modifier) -> Unit,
) {
    if (isLargeType()) {
        TwoButtons(first, second = split)
        return
    }
    Layout({
        first(Modifier)
        split(Modifier)
    }) { (one, other), constraints ->
        val room = constraints.maxWidth - 8.dp.roundToPx()
        val least = (room - 24.dp.roundToPx()) / 2
        val most = maxOf(least, room - one.maxIntrinsicWidth(Constraints.Infinity))
        val width = other.maxIntrinsicWidth(Constraints.Infinity).coerceIn(least, most)
        val end = other.measure(Constraints.fixedWidth(width))
        val start = one.measure(Constraints(room - width, room - width, minHeight = end.height))
        layout(constraints.maxWidth, start.height) {
            start.placeRelative(0, 0)
            end.placeRelative(constraints.maxWidth - width, 0)
        }
    }
}

/**
 * Google's split button, drawn as one button that is cut: the usual answer, and behind the arrow the [choices] that
 * last, in the [menu].
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
internal fun SplitButton(
    text: String,
    onClick: () -> Unit,
    choices: List<AboveChoice>,
    menu: AboveMenu,
    modifier: Modifier = Modifier,
    isEnabled: Boolean = true,
    /** The [choices] can be there without the usual answer. */
    hasChoices: Boolean = isEnabled,
    label: String = stringResource(R.string.above_more_choices),
) {
    val page = rememberMenuPage(menu, label, choices)
    val round = CornerSize(50)
    val start = RoundedCornerShape(round, ZeroCornerSize, ZeroCornerSize, round)
    val end = RoundedCornerShape(ZeroCornerSize, round, round, ZeroCornerSize)
    CompositionLocalProvider(LocalMinimumInteractiveComponentSize provides Dp.Unspecified) {
        SplitButtonLayout(
            leadingButton = {
                SplitButtonDefaults.LeadingButton(
                    onClick = onClick,
                    modifier = Modifier.offOnItsWay().heightIn(min = 40.dp).fillMaxWidth(),
                    enabled = isEnabled,
                    shapes = SplitButtonShapes(start, start, start),
                    colors = mainColors(),
                    contentPadding = buttonSpace(),
                ) { Text(text, textAlign = TextAlign.Center, style = AboveType.button) }
            },
            trailingButton = {
                SplitButtonDefaults.TrailingButton(
                    onClick = { menu.page = page },
                    modifier =
                        Modifier
                            .offOnItsWay()
                            .size(42.dp, 40.dp)
                            .opens(menu, page, shift = 5.dp)
                            .semantics { contentDescription = label },
                    enabled = hasChoices,
                    shapes = SplitButtonShapes(end, end, end),
                    // Beside a button that is off, it isn't what the person most likely wants.
                    colors = if (isEnabled) mainColors() else quietColors(),
                    contentPadding = PaddingValues(),
                ) { Icon(painterResource(DesignR.drawable.ic_chevron_down), null, Modifier.size(17.dp)) }
            },
            modifier = modifier,
            spacing = 2.dp,
        )
    }
}

@Composable
private fun CardButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier,
    colors: ButtonColors,
    isEnabled: Boolean,
    @DrawableRes icon: Int? = null,
) {
    AboveButton(onClick, modifier.heightIn(min = 40.dp), colors, isEnabled, buttonSpace()) {
        Text(text, textAlign = TextAlign.Center, style = AboveType.button)
        if (icon != null) Icon(painterResource(icon), null, Modifier.padding(start = 8.dp).size(16.dp))
    }
}

@Composable
private fun AboveButton(
    onClick: () -> Unit,
    modifier: Modifier,
    colors: ButtonColors,
    isEnabled: Boolean,
    space: PaddingValues,
    content: @Composable RowScope.() -> Unit,
) {
    // A finger still gets 48, but the space isn't kept free, for the buttons are lower than that in the drawing.
    CompositionLocalProvider(LocalMinimumInteractiveComponentSize provides Dp.Unspecified) {
        Button(
            onClick,
            modifier.offOnItsWay(),
            isEnabled,
            CircleShape,
            colors,
            contentPadding = space,
            content = content,
        )
    }
}

@Composable
@ReadOnlyComposable
private fun buttonSpace() = PaddingValues(horizontal = 12.dp, vertical = if (isLargeType()) 10.dp else 8.dp)

@Composable
private fun mainColors() = buttonColors(ZerosColors.fg1, ZerosColors.primaryButtonFg)

@Composable
private fun quietColors() = buttonColors(ZerosColors.bg4, ZerosColors.fg1)

@Composable
private fun buttonColors(
    ground: Color,
    words: Color,
) = ButtonDefaults.buttonColors(ground, words, ZerosColors.selectedBg, ZerosColors.bg5)

/** An icon alone. It takes [width] and [height], and a finger gets at least 48 around it. */
@Composable
internal fun PlainIconButton(
    @DrawableRes icon: Int,
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    width: Dp = 36.dp,
    height: Dp = 44.dp,
    size: Dp = 17.dp,
    color: Color = ZerosColors.fg2,
) {
    Box(
        modifier
            .offOnItsWay()
            .size(width, height)
            .clip(CircleShape)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label },
        Alignment.Center,
    ) { Icon(painterResource(icon), null, Modifier.size(size), color) }
}

// ---- the menu of a card

/**
 * The menu that a card opens above itself. It lies over the whole screen, so the screen makes one for all cards, draws
 * it last with [AboveMenuLayer], and takes what lies behind out of reach while it [isOpen].
 */
@Stable
public class AboveMenu {
    internal var page: MenuPage? by mutableStateOf(null)
    internal var interrupted by mutableStateOf(false)

    public val isOpen: Boolean get() = page != null
}

/** A row in the menu of a card. */
public class AboveChoice(
    internal val text: String,
    @param:DrawableRes internal val icon: Int? = null,
    internal val note: String? = null,
    internal val isDanger: Boolean = false,
    /** For one of several, of which one is chosen. Null for what does something. */
    internal val isChosen: Boolean? = null,
    internal val wrap: Boolean = false,
    internal val onClick: () -> Unit,
)

@Stable
internal class MenuPage(
    val name: String,
    val choices: State<List<AboveChoice>>,
    val anchor: ZerosMenuAnchor,
    val heading: String? = null,
    val isQueue: Boolean = false,
)

@Composable
public fun AboveMenuLayer(menu: AboveMenu) {
    var anchor by remember { mutableStateOf(ZerosMenuAnchor()) }
    menu.page?.let { anchor = it.anchor }
    ZerosMenu(
        page = menu.page,
        name = { it.name },
        onPage = { menu.page = it },
        anchor = anchor,
        hasChecks = { page -> page.choices.value.any { it.isChosen != null } },
    ) { page ->
        page.heading?.let { ZerosMenuLabel(it) }
        for (choice in page.choices.value) {
            if (choice.isDanger && choice !== page.choices.value.first()) ZerosMenuLine()
            ZerosMenuItem(
                text = choice.text,
                onClick = {
                    // A touch or accessibility action can outlive the menu it started on.
                    if (!page.isQueue || menu.page === page) {
                        menu.page = null
                        choice.onClick()
                    }
                },
                icon = choice.icon,
                role = choice.isChosen?.let { ZerosMenuRole.Choice(it) } ?: ZerosMenuRole.Action,
                note = choice.note,
                wrap = choice.wrap,
                isDanger = choice.isDanger,
            )
        }
    }
    // A server update closed the menu while a finger could still be on its way to it.
    if (menu.interrupted) {
        if (!menu.isOpen) Box(Modifier.fillMaxSize().ignoresTaps())
        LaunchedEffect(menu) {
            delay(STILL)
            menu.interrupted = false
        }
    }
}

/** The three dots at the end of a [CardLine], with the [choices] behind them. */
@Composable
internal fun MoreButton(
    choices: List<AboveChoice>,
    menu: AboveMenu,
    label: String = stringResource(R.string.session_more),
) {
    MoreButton(rememberMenuPage(menu, label, choices), menu)
}

@Composable
internal fun MoreButton(
    page: MenuPage,
    menu: AboveMenu,
) {
    val place = Modifier.opens(menu, page, UnderDots)
    PlainIconButton(R.drawable.ic_above_more, page.name, { menu.page = page }, place, size = 18.dp)
}

@Composable
internal fun rememberMenuPage(
    menu: AboveMenu,
    name: String,
    choices: List<AboveChoice>,
): MenuPage {
    val shown = rememberUpdatedState(choices)
    val anchor = LocalCardAnchor.current ?: remember { ZerosMenuAnchor() }
    val page = remember(name, anchor) { MenuPage(name, shown, anchor) }
    // The card can go while its menu is open, because someone answered on another device.
    DisposableEffect(menu, page) { onDispose { if (menu.page === page) menu.page = null } }
    return page
}

/**
 * Several buttons of a card share its anchor, so only the one whose menu is open says where it is. The menu stands
 * [shift] further right than the button.
 */
internal fun Modifier.opens(
    menu: AboveMenu,
    page: MenuPage,
    shift: Dp = 0.dp,
): Modifier = if (menu.page === page) offset(shift).zerosMenuButton(page.anchor).offset(-shift) else this

/** Keeps the whole card free of its menu. */
internal val LocalCardAnchor = staticCompositionLocalOf<ZerosMenuAnchor?> { null }

// ---- content

/** The answers of a question under each other, as one block. */
@Composable
internal fun ChoiceList(
    modifier: Modifier = Modifier,
    selectable: Boolean = true,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(
        modifier
            .fillMaxWidth()
            .then(
                if (selectable) Modifier.selectableGroup() else Modifier,
            ).clip(RoundedCornerShape(14.dp)),
        Arrangement.spacedBy(2.dp),
        content = content,
    )
}

/** One answer, with Google's round button or, where [several] can be chosen, a [TickBox]. */
@Composable
internal fun ChoiceRow(
    text: String,
    isChosen: Boolean,
    onChange: ((Boolean) -> Unit)?,
    modifier: Modifier = Modifier,
    several: Boolean = false,
    isRecommended: Boolean = false,
    note: String? = null,
) {
    val quiet = if (isChosen) ZerosColors.fg2 else ZerosColors.fg3
    val touch =
        if (onChange == null) {
            Modifier
        } else if (several) {
            Modifier.toggleable(isChosen, role = Role.Checkbox, onValueChange = onChange)
        } else {
            Modifier.selectable(isChosen, role = Role.RadioButton) { onChange(true) }
        }
    val mark = @Composable {
        if (several) {
            TickBox(isChosen)
        } else {
            RadioButton(isChosen, null, colors = RadioButtonDefaults.colors(ZerosColors.fg1, ZerosColors.fg3))
        }
    }
    val recommended = stringResource(R.string.above_recommended)
    ChoiceGround(
        isChosen = isChosen,
        modifier = modifier.offOnItsWay(),
        touch = touch,
        lead = if (onChange == null) null else mark,
    ) {
        Text(
            buildAnnotatedString {
                append(text.withShortWords())
                if (isRecommended) withStyle(SpanStyle(quiet)) { append(" · $recommended") }
            },
            color = ZerosColors.fg1,
            style = AboveType.choice,
        )
        if (note != null) Text(note.withShortWords(), color = quiet, style = AboveType.choiceNote)
    }
}

/** Google's box is larger, with sharper corners. The row says whether it [isTicked]. */
@Composable
private fun TickBox(isTicked: Boolean) {
    val shape = RoundedCornerShape(3.dp)
    Crossfade(isTicked, Modifier.size(18.dp), tween(IN)) { ticked ->
        if (ticked) {
            Box(Modifier.fillMaxSize().background(ZerosColors.fg1, shape), Alignment.Center) {
                Icon(painterResource(R.drawable.ic_above_tick), null, Modifier.size(14.dp), ZerosColors.primaryButtonFg)
            }
        } else {
            Box(Modifier.fillMaxSize().border(2.dp, ZerosColors.fg3, shape))
        }
    }
}

/** The ground of a [ChoiceRow], also for a row where a person can write. */
@Composable
internal fun ChoiceGround(
    isChosen: Boolean,
    modifier: Modifier = Modifier,
    /** Makes the whole row take the tap. */
    touch: Modifier = Modifier,
    lead: (@Composable () -> Unit)?,
    content: @Composable ColumnScope.() -> Unit,
) {
    Row(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(if (isChosen) 12.dp else 4.dp))
            .background(if (isChosen) ZerosColors.bg4 else ZerosColors.selectedBg)
            .then(touch)
            .heightIn(min = 42.dp)
            .padding(horizontal = 12.dp, vertical = 9.dp),
        Arrangement.spacedBy(12.dp),
    ) {
        if (lead !=
            null
        ) {
            Box(Modifier.width(20.dp).height(with(LocalDensity.current) { 22.sp.toDp() }), Alignment.Center) {
                // The button is higher than a line of small type.
                Box(Modifier.wrapContentSize(unbounded = true)) { lead() }
            }
        }
        Column(Modifier.weight(1f), content = content)
    }
}

/** A command or a path. A long one scrolls to the side, and a tap shows all of it. */
@Composable
internal fun CodeBox(
    text: String,
    modifier: Modifier = Modifier,
    onCopy: (() -> Unit)? = null,
) {
    val scroll = rememberScrollState()
    var isWrapped by rememberSaveable(text) { mutableStateOf(false) }
    val label = stringResource(if (isWrapped) R.string.chat_show_less else R.string.above_show_all)
    val canUnfold = isWrapped || scroll.maxValue in 1..<Int.MAX_VALUE
    val unfolds = if (canUnfold) Modifier.clickable(onClickLabel = label) { isWrapped = !isWrapped } else Modifier
    LeftToRight {
        Row(modifier.fillMaxWidth().clip(BoxShape).background(ZerosColors.bg1)) {
            Text(
                text.withShortWords(),
                Modifier
                    .weight(1f)
                    .then(unfolds)
                    .then(if (isWrapped) Modifier else Modifier.movesSideways(scroll))
                    .padding(horizontal = 12.dp, vertical = 9.dp),
                color = ZerosColors.fg1,
                softWrap = isWrapped,
                style = AboveType.code,
            )
            if (onCopy != null) {
                PlainIconButton(
                    R.drawable.ic_above_copy,
                    stringResource(R.string.chat_copy),
                    onCopy,
                    width = 38.dp,
                    height = 38.dp,
                )
            }
        }
    }
}

/** The end of a line that goes on fades, so nobody takes it for all of it. */
internal fun Modifier.movesSideways(place: ScrollState): Modifier =
    fadesOut(place, isCut = false, ZerosColors.bg1).horizontalScroll(place)

/** What a tool is called with, each value beside its name. More than [VALUES] unfold with a tap. */
@Composable
internal fun ValuesTable(
    values: List<Pair<String, String>>,
    modifier: Modifier = Modifier,
) {
    var isUnfolded by rememberSaveable(values) { mutableStateOf(values.size <= VALUES) }
    val isLarge = isLargeType()
    Column(
        modifier
            .fillMaxWidth()
            .clip(BoxShape)
            .background(ZerosColors.bg1)
            .padding(vertical = 6.dp),
    ) {
        for ((name, value) in if (isUnfolded) values else values.take(VALUES)) {
            val row = Modifier.semantics(mergeDescendants = true) {}.padding(horizontal = 12.dp, vertical = 5.dp)
            if (isLarge) {
                Column(row) { Value(name, value, Modifier) }
            } else {
                Row(row, Arrangement.spacedBy(12.dp)) { Value(name, value, Modifier.width(76.dp)) }
            }
        }
        if (!isUnfolded) {
            val more = values.size - VALUES
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable(role = Role.Button) { isUnfolded = true }
                    .padding(horizontal = 12.dp, vertical = 5.dp),
                Arrangement.spacedBy(4.dp),
                Alignment.CenterVertically,
            ) {
                Text(
                    pluralStringResource(R.plurals.above_values_more, more, more),
                    color = ZerosColors.fg2,
                    style = ZerosType.small,
                )
                Icon(painterResource(DesignR.drawable.ic_chevron_down), null, Modifier.size(15.dp), ZerosColors.fg3)
            }
        }
    }
}

@Composable
private fun Value(
    name: String,
    value: String,
    modifier: Modifier,
) {
    Text(name.withShortWords(), modifier, ZerosColors.fg3, style = ZerosType.small)
    Text(value.withShortWords(), color = ZerosColors.fg1, style = ZerosType.small)
}

/** The sizes that only these cards have. */
internal object AboveType {
    val title: TextStyle = ZerosType.label.copy(lineHeight = 22.sp)
    val line: TextStyle = ZerosType.text.copy(lineHeight = 21.sp)
    val strongLine: TextStyle = line.copy(fontWeight = FontWeight.Medium)
    val note: TextStyle = ZerosType.note.copy(fontSize = 13.5.sp)
    val button: TextStyle = ZerosType.text.copy(fontWeight = FontWeight.Medium)
    val choice: TextStyle = ZerosType.text.copy(lineHeight = 22.sp)
    val choiceNote: TextStyle = note.copy(lineHeight = 19.sp)
    val code: TextStyle = ZerosType.code.copy(fontSize = 13.sp, textDirection = TextDirection.Ltr)
}

/** From here on two things no longer fit beside each other. */
@Composable
@ReadOnlyComposable
internal fun isLargeType(): Boolean = LocalDensity.current.fontScale >= 1.5f

private val BoxShape = RoundedCornerShape(10.dp)

/** The menu of three dots ends closer to them than their button does. */
internal val UnderDots = (-4).dp
private const val VALUES = 4
internal const val STILL = 500L
internal const val HALF = .5f

/** With usual type, the least height that has room for some lines and the buttons. */
private val LOW = 170.dp

// As the menus.
private const val IN = 120
private const val OUT = 75
