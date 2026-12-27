package build.zeros.session.workspace

import android.content.Context
import android.view.accessibility.AccessibilityManager
import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import build.zeros.core.home.Connection
import build.zeros.core.rooms.ClosedRoom
import build.zeros.core.rooms.RoomRefusal
import build.zeros.core.rooms.RoomsState
import build.zeros.core.rooms.SessionNotice
import build.zeros.core.rooms.SessionNotices
import build.zeros.core.rooms.SessionRights
import build.zeros.design.ZerosPill
import build.zeros.design.withShortWords
import build.zeros.session.R
import kotlinx.coroutines.delay
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

/** What a notice leads to. All but the first are for `WorkspaceRooms`. */
public class SessionNoticeActions(
    /** The person taps "Not up to date". */
    public val onTryAgain: () -> Unit,
    public val onUndo: () -> Unit,
    /** The time to undo it is over. */
    public val onForgetClosed: (ClosedRoom) -> Unit,
    /** It was said long enough. */
    public val onForgetRefusal: () -> Unit,
)

/**
 * The one thing to say below the title of a session, for the place that `SessionFrame` has for it. Null while there is
 * nothing. What was just done comes before what lasts, and of several the last one is said first. One that it covered
 * comes back while its time isn't over.
 */
@Composable
public fun sessionNotice(
    notices: SessionNotices,
    rooms: RoomsState,
    connection: Connection,
    /** The last read of the session failed. */
    isMissed: Boolean,
    /** Null while nothing is known of the workspace. */
    rights: SessionRights?,
    actions: SessionNoticeActions,
    /** Without a session on screen, the screen itself says why nothing is there. */
    hasSession: Boolean = true,
): (@Composable () -> Unit)? {
    val passing by notices.passing.collectAsState()
    val closed = rooms.justClosed
    val refusal = rooms.refusal
    val context = LocalContext.current
    val now by rememberUpdatedState(actions)
    LaunchedEffect(closed) {
        if (closed == null) return@LaunchedEffect
        delay(noticeTime(context, closed.notice))
        now.onForgetClosed(closed)
    }
    LaunchedEffect(refusal) {
        if (refusal == null) return@LaunchedEffect
        delay(noticeTime(context, REFUSAL, hasButton = false))
        now.onForgetRefusal()
    }
    val last = remember { Arrivals() }.last(passing, closed?.notice, refusal)
    if (last is RoomRefusal) return { key(last) { ZerosPill(stringResource(last.word)) } }
    val notice = SessionNotice.of(last as SessionNotice.Passing?, connection, isMissed, rights, hasSession)
    // Every notice is a new pill, so a screen reader reads each of them once.
    return notice?.let { { key(it) { Pill(it, actions) } } }
}

private val ClosedRoom.notice get() = SessionNotice.ChatClosed(id, name)

/** What is said, in the order in which it came. */
private class Arrivals {
    private var known = emptyList<Any>()

    fun last(vararg said: Any?): Any? {
        val now = said.filterNotNull()
        known = known.filter { it in now } + now.filter { it !in known }
        return known.lastOrNull()
    }
}

@Composable
private fun Pill(
    notice: SessionNotice,
    actions: SessionNoticeActions,
) {
    when (notice) {
        is SessionNotice.ChatClosed -> {
            val undo = stringResource(R.string.above_queue_undo)
            val name = notice.name
            if (name == null) {
                ZerosPill(stringResource(R.string.workspace_notice_closed), action = undo, onClick = actions.onUndo)
            } else if (isLargeType()) {
                // Nothing is cut on several lines, so the end follows the name wherever that ends.
                val words = stringResource(R.string.workspace_notice_closed_name, name)
                ZerosPill(words.withShortWords(), action = undo, onClick = actions.onUndo)
            } else {
                val (before, after) = stringResource(R.string.workspace_notice_closed_name, PLACE).split(PLACE)
                ZerosPill((before + name).withShortWords(), end = after, action = undo, onClick = actions.onUndo)
            }
        }

        SessionNotice.Copied -> {
            ZerosPill(stringResource(R.string.chat_copied))
        }

        SessionNotice.TooLong -> {
            ZerosPill(stringResource(R.string.workspace_notice_too_long))
        }

        SessionNotice.NotLoaded -> {
            ZerosPill(stringResource(R.string.chat_missed))
        }

        SessionNotice.NotGiven -> {
            ZerosPill(stringResource(R.string.workspace_setup_not_given))
        }

        is SessionNotice.Lasting -> {
            val isMissed = notice == SessionNotice.Lasting.NotUpToDate
            ZerosPill(stringResource(notice.word), onClick = actions.onTryAgain.takeIf { isMissed })
        }
    }
}

@get:StringRes
private val SessionNotice.Lasting.word: Int
    get() =
        when (this) {
            SessionNotice.Lasting.Offline -> R.string.workspace_offline
            SessionNotice.Lasting.Reconnecting -> R.string.workspace_reconnecting
            SessionNotice.Lasting.NotUpToDate -> R.string.workspace_not_up_to_date
            SessionNotice.Lasting.Archived -> R.string.workspace_details_state_archived
            SessionNotice.Lasting.ViewOnly -> R.string.workspace_notice_view_only
        }

/** How long a notice stays for this person: some set in the phone that they need longer to read or to tap. */
public fun noticeTime(
    context: Context,
    notice: SessionNotice.Passing,
): Duration = noticeTime(context, notice.time, hasButton = notice is SessionNotice.ChatClosed)

private fun noticeTime(
    context: Context,
    usual: Duration,
    hasButton: Boolean,
): Duration {
    val manager = context.getSystemService(AccessibilityManager::class.java) ?: return usual
    val controls = if (hasButton) AccessibilityManager.FLAG_CONTENT_CONTROLS else 0
    val content = AccessibilityManager.FLAG_CONTENT_TEXT or controls
    return manager.getRecommendedTimeoutMillis(usual.inWholeMilliseconds.toInt(), content).milliseconds
}

/** How long a change that failed is said. */
private val REFUSAL = 4.seconds

/** Stands where the name comes. No text has it. */
private const val PLACE = "\u0000"
