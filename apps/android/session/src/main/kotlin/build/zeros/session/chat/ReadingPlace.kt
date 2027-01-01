package build.zeros.session.chat

import androidx.compose.foundation.gestures.animateScrollBy
import androidx.compose.foundation.lazy.LazyListItemInfo
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import build.zeros.core.turns.Asked
import build.zeros.core.turns.Working
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlin.math.abs

/**
 * Where a person reads in a chat: at its end, which they follow, or further up.
 *
 * The list runs from top to bottom like any other. One that is turned upside down holds on to its lower edge, so it
 * follows the end by itself, but an answer that grows there would push away the lines above it that somebody reads.
 * This one holds on to the first line on screen, whatever happens below it. Only following the end has to be done
 * here, and should that ever come a frame late, the new line is late and nothing jumps.
 */
@Stable
internal class ReadingPlace private constructor(
    val list: LazyListState,
    isFollowing: Boolean,
    /** Where a person was before the screen went away, until the list stands there again. */
    private var kept: Kept?,
) {
    constructor(chat: ShownChat) : this(LazyListState(chat.size, END), isFollowing = true, kept = null)

    var isFollowing by mutableStateOf(isFollowing)
        private set

    var quotePadding by mutableIntStateOf(0)
        private set

    /** Something came at the end while the person read further up. */
    var hasNews by mutableStateOf(false)
        private set

    /** So far from the end that the way back needs a button. */
    val isAway: Boolean by derivedStateOf { !this.isFollowing && list.toEnd() > near }

    /** What still counts as the end. */
    private var near = 0

    /** The list begins with this line of [chat]. What is above it comes in steps. */
    private var start by mutableIntStateOf(0)
    private var chat: ShownChat? = null
    private var fresh: Set<String> = emptySet()
    private var size: IntSize? = null
    private var space = 0

    /** It just came at the end, before the eyes of the person. */
    fun isFresh(key: String): Boolean = key in fresh

    /** The turn that this answer ends, if there is small print to it. */
    fun turn(key: String): String? = chat?.let { it.turn(it.place(key)) }

    /** The first line of the [next] page that is in the list. */
    fun start(next: ShownChat): Int {
        val start = start
        return Snapshot.withoutReadObservation {
            when {
                next === chat -> start

                // A finger that still scrolls needs its lines where they are.
                follows(next) && !list.isScrollInProgress -> 0

                else -> anchor(next)?.let { maxOf(0, it.place - ((it.index ?: 1) - 1) - STEP) } ?: 0
            }
        }
    }

    /** Holds what is read where it is, or follows the end. Comes before the list is measured with the [next] page. */
    fun show(
        next: ShownChat,
        nextStart: Int,
    ) {
        val last = chat
        val anchor = anchor(next)
        // Nothing of what was here is left, so there is only the end to go to.
        val isFollowing = follows(next) || (last != null && anchor == null)
        chat = next
        start = nextStart
        this.isFollowing = isFollowing
        if (last == null) return
        if (last !== next) {
            fresh = if (isFollowing) next.newSince(last) else emptySet()
            if (!isFollowing) {
                val end = next.lines.lastOrNull()?.item
                // The same working line can stay below a growing answer.
                if (end != last.lines.lastOrNull()?.item ||
                    (end is Working && next.beforeWork() != last.beforeWork())
                ) {
                    hasNews = true
                }
            }
        }
        if (isFollowing) {
            // A finger that still scrolls holds nothing any more if all of it is gone.
            if (anchor == null || !list.isScrollInProgress) list.requestScrollToItem(next.size - nextStart, END)
        } else if (anchor != null) {
            val index = anchor.place - nextStart + 1
            // The list holds its first line itself, unless that is gone or too far away now.
            val holds = anchor.index == list.firstVisibleItemIndex && abs(index - anchor.index) <= STEP
            if (!holds) list.requestScrollToItem(index, anchor.offset)
        }
    }

    private fun ShownChat.beforeWork() = lines.getOrNull(lines.lastIndex - 1)?.item

    /** Puts more of the lines that are here already into the list. */
    fun showEarlier() {
        start = maxOf(0, start - STEP)
    }

    /**
     * The list gets another [size], and its lines begin below a [space] for what may stand there. The end stays at the
     * lower edge, also above a keyboard that opens, and other lines stay where they are on the screen. Only the very
     * first ones make room.
     */
    fun resize(
        size: IntSize,
        space: Int,
    ): Unit =
        Snapshot.withoutReadObservation {
            val more = space - this.space
            val isFirst = this.size == null
            val isSame = this.size == size && more == 0
            this.size = size
            this.space = space
            if (isFirst || isSame || list.isScrollInProgress) return@withoutReadObservation
            if (isFollowing) {
                list.requestScrollToItem(list.layoutInfo.totalItemsCount - 1, END)
            } else if (more != 0 && list.canScrollBackward) {
                list.requestScrollToItem(list.firstVisibleItemIndex, list.firstVisibleItemScrollOffset + more)
            }
        }

    /** Watches what a person scrolls and what grows. */
    suspend fun watch(near: Int) {
        this.near = near
        goBack()
        var last = Seen(isMoving = false, null, 0)
        snapshotFlow { list.seen() }.collect { seen ->
            if (seen.isMoving) {
                isFollowing = seen.toEnd <= 0
            } else if (last.isMoving || seen.toEnd <= 0 || seen.first != last.first) {
                isFollowing = seen.toEnd <= near
            }
            last = seen
            if (seen.isMoving || isFollowing || seen.toEnd > near) quotePadding = 0
            if (isFollowing) {
                hasNews = false
                if (!seen.isMoving && seen.toEnd > 0) list.requestScrollToItem(list.layoutInfo.totalItemsCount - 1, END)
            }
        }
    }

    suspend fun goToEnd() {
        list.animateScrollToItem(maxOf(0, list.layoutInfo.totalItemsCount - 1))
        // That is the first line of the last message, which may be longer than the screen.
        val distance = list.toEnd()
        if (distance > 0) list.animateScrollBy(distance.toFloat())
        isFollowing = true
        // An answer may have grown on the way.
        if (list.toEnd() > 0) list.requestScrollToItem(list.layoutInfo.totalItemsCount - 1, END)
    }

    /** Shows the line at this place of the [chat] as the first one. */
    suspend fun goTo(line: Int) {
        val chat = chat ?: return
        isFollowing = false
        if (line < start) {
            start = maxOf(0, line - AHEAD)
            // The list has them after the next frame.
            snapshotFlow { list.layoutInfo.totalItemsCount }.first { it > chat.size - start }
        }
        list.scrollToItem(line - start + 1)
    }

    /** The pills can disappear before the field grows, briefly letting the list scroll back to its end. */
    fun stayForQuote() {
        if (isFollowing && list.canScrollBackward) quotePadding = list.layoutInfo.afterContentPadding
        stay()
    }

    /** The person wants to see this place, also if it is at the end. */
    fun stay() {
        isFollowing = false
    }

    /** A message got shorter. If its first line is above the screen, it comes back. */
    fun showTop(key: String) {
        val line = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key == key } ?: return
        if (line.offset < 0) list.requestScrollToItem(line.index)
    }

    /** The lines are another height now if the phone was turned. */
    private suspend fun goBack() {
        repeat(2) {
            val kept = kept ?: return
            snapshotFlow { list.layoutInfo.totalItemsCount }.first { it > 0 }
            val index = (chat?.place(kept.key) ?: -1) - start + 1
            val line = list.layoutInfo.visibleItemsInfo.firstOrNull { it.index == index }
            if (line == null) {
                list.requestScrollToItem(maxOf(0, index))
                withLayout()
            } else {
                this.kept = null
                if (line.size == kept.size || kept.offset <= 0) return
                list.requestScrollToItem(index, (kept.offset.toLong() * line.size / kept.size).toInt())
            }
        }
        kept = null
    }

    private suspend fun withLayout() {
        val before = list.layoutInfo
        snapshotFlow { list.layoutInfo }.first { it !== before }
    }

    private fun follows(next: ShownChat): Boolean = isFollowing || chat?.let { next.hasSentSince(it) } == true

    /**
     * The first message on screen that [next] has too. The one before it may still show in the space at the top. If all
     * of them are gone, it is the nearest one above that is still there, or else the nearest one below.
     */
    private fun anchor(next: ShownChat): Anchor? {
        val first = maxOf(1, list.firstVisibleItemIndex)
        val seen = list.layoutInfo.visibleItemsInfo.firstOrNull { it.index >= first && next.place(it.text) >= 0 }
        if (seen != null) return Anchor(next.place(seen.text), -seen.offset, seen.index)
        val lines = chat?.lines ?: return null
        val here = minOf(start + first - 1, lines.lastIndex)
        return ((here downTo 0).asSequence() + (here + 1..lines.lastIndex))
            .map { next.place(lines[it].key) }
            .firstOrNull { it >= 0 }
            ?.let { Anchor(it, offset = 0, index = null) }
    }

    private fun keep(): Kept? {
        if (isFollowing) return null
        val line = list.layoutInfo.visibleItemsInfo.firstOrNull { it.index > 0 } ?: return kept
        return kept ?: Kept(line.text, -line.offset, line.size)
    }

    /** What the list holds on to when another page comes. */
    private class Anchor(
        /** Where the line is in that page. */
        val place: Int,
        /** How much of it is above the screen. */
        val offset: Int,
        /** Where it is in the list now, if it is on the screen. */
        val index: Int?,
    )

    private class Kept(
        val key: String,
        /** How much of the line is above the screen, of its [size]. */
        val offset: Int,
        val size: Int,
    )

    companion object {
        /** Further down than anything, so the list ends up at its end. */
        private const val END = Int.MAX_VALUE / 2

        /** A list finds its first line again up to 100 places away. A request instead would stop the finger. */
        private const val STEP = 90

        fun saver(chat: ShownChat): Saver<ReadingPlace, Any> =
            listSaver(
                save = { place -> place.keep()?.let { listOf(it.key, it.offset, it.size) }.orEmpty() },
                restore = { saved ->
                    val key = saved.getOrNull(0) as? String
                    // A group that was cut by the first page is called after its first step there.
                    val place = key?.let(chat::placeOf) ?: -1
                    if (key == null || place < 0) {
                        ReadingPlace(chat)
                    } else {
                        val kept = Kept(key, saved[1] as Int, saved[2] as Int)
                        ReadingPlace(LazyListState(place + 1, kept.offset), isFollowing = false, kept)
                    }
                },
            )
    }
}

@Composable
internal fun rememberReadingPlace(chat: ShownChat): ReadingPlace {
    val place = rememberSaveable(saver = ReadingPlace.saver(chat)) { ReadingPlace(chat) }
    val near = with(LocalDensity.current) { NEAR.roundToPx() }
    LaunchedEffect(place, near) { place.watch(near) }
    return place
}

/** A message that the person wants to see. Each wish is a new one. */
@Stable
public class Goal internal constructor(
    internal val message: String,
) {
    /** The line that shows it, once it was found. */
    internal var line: String? by mutableStateOf(null)

    /** The light behind it was on, and doesn't come again when the person comes back to the chat. */
    internal var wasLit: Boolean = false

    /** It isn't there, or what is above couldn't be loaded. */
    internal var isMissing: Boolean = false
}

/** Goes to the message, and first gets all that is newer than it. */
@Composable
internal fun GoTo(
    goal: Goal?,
    place: ReadingPlace,
    state: ChatContentState.Messages,
    onLoad: () -> Unit,
) {
    LaunchedEffect(goal, state.chat, state.isLoadingOlder, state.isMissingOlder, state.isGettingNews) {
        if (goal == null || goal.isMissing || goal.line != null) return@LaunchedEffect
        val line = state.chat.placeOf(goal.message)
        when {
            line >= 0 -> {
                try {
                    place.goTo(line)
                } catch (stopped: CancellationException) {
                    // A finger has the list. It must not jump at some later moment.
                    if (isActive) goal.isMissing = true
                    throw stopped
                }
                goal.line = state.chat.lines[line].key
            }

            !state.hasOlder || state.isMissingOlder -> {
                // It may be among the news.
                goal.isMissing = !state.isGettingNews
            }

            !state.isLoadingOlder -> {
                onLoad()
            }
        }
    }
}

/** Gets what is above before the person is there. */
@Composable
internal fun LoadOlder(
    place: ReadingPlace,
    state: ChatContentState.Messages,
    /** Where the list begins in the chat. */
    start: Int,
    onLoad: () -> Unit,
) {
    val isBusy by rememberUpdatedState(state.isLoadingOlder)
    val load by rememberUpdatedState(onLoad)
    val first =
        state.chat.lines
            .firstOrNull()
            ?.key
    LaunchedEffect(place, first, state.oldest, start, state.hasOlder) {
        val list = place.list
        snapshotFlow { list.firstVisibleItemIndex <= AHEAD }.first { it }
        if (start > 0) {
            place.showEarlier()
            return@LaunchedEffect
        }
        while (state.hasOlder) {
            if (!isBusy) load()
            // It may not come. Then the next scroll up here asks again.
            snapshotFlow { list.isScrollInProgress }.first { !it }
            snapshotFlow { list.isScrollInProgress && list.firstVisibleItemIndex <= AHEAD }.first { it }
        }
    }
}

private data class Seen(
    val isMoving: Boolean,
    /** The first line and its place. What grows at the end doesn't change it, only a scroll does, also a short one. */
    val first: Pair<Any, Int>?,
    val toEnd: Int,
)

private fun LazyListState.seen(): Seen {
    val first = layoutInfo.visibleItemsInfo.firstOrNull()?.let { it.key to it.offset }
    return Seen(isScrollInProgress, first, toEnd())
}

/** How far the end of the list is below its lower edge. */
private fun LazyListState.toEnd(): Int {
    val layout = layoutInfo
    val last = layout.visibleItemsInfo.lastOrNull() ?: return 0
    if (last.index < layout.totalItemsCount - 1) return Int.MAX_VALUE
    return last.offset + last.size - (layout.viewportEndOffset - layout.afterContentPadding)
}

private val LazyListItemInfo.text: String get() = key.toString()

/** The person sent a message, from this phone. */
private fun ShownChat.hasSentSince(last: ShownChat): Boolean =
    lines.takeLast(3).any { line ->
        val asked = line.item as? Asked
        asked != null && asked.isOnItsWay && asked.author == null && last.place(line.key) < 0
    }

private val NEAR = 32.dp
private const val AHEAD = 20
