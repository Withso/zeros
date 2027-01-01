package build.zeros.design

import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.roundToIntRect

/**
 * Where a [ZerosMenu] opens that belongs to one button. It favors one side, moves to the other when there is
 * more room there and it needs it, and follows its button when the keyboard comes or goes.
 */
@Stable
public class ZerosMenuAnchor(
    /** Between the menu and what it stands above. */
    internal val gap: Dp = 8.dp,
    internal val offsetX: Dp = 0.dp,
    /** A tile can be in the middle of a short window with too little room on either side. */
    internal val canCoverButton: Boolean = false,
    internal val preferBelow: Boolean = false,
) {
    internal var button: Rect? by mutableStateOf(null)
    internal var clear: Rect? by mutableStateOf(null)

    /** Where the menu went last. It grows out of this corner. */
    internal var spot: MenuSpot by mutableStateOf(MenuSpot(IntOffset.Zero, isAbove = true, isAtEnd = false))
}

/** The button that opens the menu of [anchor]. */
public fun Modifier.zerosMenuButton(anchor: ZerosMenuAnchor): Modifier =
    onGloballyPositioned { anchor.button = it.boundsInRoot() }

/** What the menu of [anchor] leaves free as long as there is room, such as the whole field around its button. */
public fun Modifier.zerosMenuClears(anchor: ZerosMenuAnchor): Modifier =
    onGloballyPositioned { anchor.clear = it.boundsInRoot() }

/** A corner of the menu on the screen, and on which side of its button that is. */
internal data class MenuSpot(
    val offset: IntOffset,
    val isAbove: Boolean,
    val isAtEnd: Boolean,
)

/** Everything in pixels. [screen] is the part of the screen that a menu may use. */
internal class MenuPlacing(
    private val screen: IntRect,
    private val button: IntRect,
    /** The top of what stays free if it can. */
    private val clear: Int,
    private val gap: Int,
    private val offsetX: Int = 0,
    private val canCoverButton: Boolean = false,
    private val preferBelow: Boolean = false,
) {
    private val roomAbove = button.top - gap - screen.top
    private val roomBelow = screen.bottom - button.bottom - gap

    /** No menu is higher than this. A longer one scrolls. */
    val maxHeight: Int = if (canCoverButton) screen.height.coerceAtLeast(0) else maxOf(roomAbove, roomBelow, 0)

    fun spot(menu: IntSize): MenuSpot {
        // In the middle of the screen a wide menu may have no room before its button. It goes beyond it then.
        val isAtEnd = button.center.x > screen.center.x && button.right - menu.width >= screen.left
        val x = if (isAtEnd) button.right - menu.width else button.left
        val isAbove =
            when {
                preferBelow && menu.height <= roomBelow -> false
                else -> menu.height <= roomAbove || roomAbove >= roomBelow
            }
        val y =
            if (isAbove) {
                val nearest = button.top - gap - menu.height
                (clear - gap - menu.height).coerceIn(minOf(screen.top, nearest), nearest)
            } else {
                button.bottom + gap
            }
        val rightmost = maxOf(screen.left, screen.right - menu.width)
        val left = (x.coerceIn(screen.left, rightmost) + offsetX).coerceIn(screen.left, rightmost)
        val top = y.coerceIn(screen.top, maxOf(screen.top, screen.bottom - menu.height))
        return MenuSpot(IntOffset(left, top), isAbove, isAtEnd)
    }
}

/** Puts its one child where the menu of [anchor] belongs. It fills the whole screen. */
@Composable
internal fun MenuPlace(
    anchor: ZerosMenuAnchor,
    content: @Composable () -> Unit,
) {
    val bars = WindowInsets.systemBars.union(WindowInsets.displayCutout).union(WindowInsets.ime)
    Layout(content, Modifier.fillMaxSize()) { menus, constraints ->
        val side = SIDE.roundToPx()
        val screen =
            IntRect(
                left = side,
                top = bars.getTop(this) + EDGE.roundToPx(),
                right = constraints.maxWidth - side,
                bottom = constraints.maxHeight - bars.getBottom(this) - EDGE.roundToPx(),
            )
        val button = anchor.button?.roundToIntRect() ?: IntRect(screen.bottomLeft, IntSize.Zero)
        val clear = minOf(anchor.clear?.roundToIntRect()?.top ?: button.top, button.top)
        val placing =
            MenuPlacing(
                screen,
                button,
                clear,
                anchor.gap.roundToPx(),
                anchor.offsetX.roundToPx(),
                anchor.canCoverButton,
                anchor.preferBelow,
            )
        // A closed menu is no child at all.
        val menu =
            menus.firstOrNull()?.measure(
                Constraints(maxWidth = maxOf(screen.width, 0), maxHeight = placing.maxHeight),
            )
        layout(constraints.maxWidth, constraints.maxHeight) {
            if (menu != null) {
                val spot = placing.spot(IntSize(menu.width, menu.height))
                anchor.spot = spot
                menu.place(spot.offset)
            }
        }
    }
}

private val SIDE = 12.dp
private val EDGE = 4.dp
