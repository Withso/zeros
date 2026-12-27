package build.zeros.session.workspace

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.core.home.AgeUnit
import build.zeros.core.home.RowAge
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.RoomEdit
import build.zeros.core.rooms.RoomRefusal
import build.zeros.core.rooms.RoomState
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosWorkingMark
import build.zeros.design.withShortWords
import build.zeros.session.R
import java.time.ZonedDateTime

/** What a chat is called on screen. */
@Composable
@ReadOnlyComposable
internal fun Room.name(): String =
    title?.withShortWords()
        ?: stringResource(if (isNew) R.string.session_new_chat else R.string.workspace_chats_unnamed)

/** What its sign says. A read chat has nothing to say. */
@get:StringRes
internal val RoomState.word: Int?
    get() =
        when (this) {
            RoomState.Working -> R.string.session_working
            RoomState.NeedsYou -> R.string.workspace_chats_needs_you
            RoomState.Done -> R.string.chat_done
            RoomState.Read -> null
        }

/** The signs of Home: the moving mark while an agent works, a dot in the color of the state, and else a quiet one. */
@Composable
internal fun ChatSign(room: Room) {
    when (room.state) {
        RoomState.Working -> ZerosWorkingMark(room.id)
        RoomState.NeedsYou -> ChatDot(ZerosColors.orangeText)
        RoomState.Done -> ChatDot(ZerosColors.violetText)
        RoomState.Read -> ChatDot(ZerosColors.bg5, 5.dp)
    }
}

@Composable
private fun ChatDot(
    color: Color,
    size: Dp = 8.dp,
) {
    Box(Modifier.size(size).background(color, CircleShape))
}

/** How long ago it was last active, which is now for an agent at work. Null when nobody knows. */
internal fun Room.age(now: ZonedDateTime): RowAge? =
    if (state == RoomState.Working) RowAge(AgeUnit.Now) else at?.let { RowAge.short(it, now.toInstant(), now.zone) }

/** "4m". */
@Composable
@ReadOnlyComposable
internal fun RowAge.brief(): String =
    when (unit) {
        AgeUnit.Now -> stringResource(R.string.workspace_chats_age_now)
        AgeUnit.Minutes -> stringResource(R.string.workspace_chats_age_minutes, count)
        AgeUnit.Hours -> stringResource(R.string.workspace_chats_age_hours, count)
        AgeUnit.Days, AgeUnit.Weeks, AgeUnit.Months -> stringResource(R.string.workspace_chats_age_days, count)
        AgeUnit.Years -> stringResource(R.string.workspace_chats_age_years, count)
    }

/** "4 minutes ago", for a screen reader. */
@Composable
@ReadOnlyComposable
internal fun RowAge.spoken(): String =
    when (unit) {
        AgeUnit.Now -> {
            stringResource(R.string.workspace_chats_age_now)
        }

        AgeUnit.Minutes -> {
            pluralStringResource(R.plurals.workspace_chats_ago_minutes, count, count)
        }

        AgeUnit.Hours -> {
            pluralStringResource(R.plurals.workspace_chats_ago_hours, count, count)
        }

        AgeUnit.Days, AgeUnit.Weeks, AgeUnit.Months -> {
            pluralStringResource(
                R.plurals.workspace_chats_ago_days,
                count,
                count,
            )
        }

        AgeUnit.Years -> {
            pluralStringResource(R.plurals.workspace_chats_ago_years, count, count)
        }
    }

/** What to say about a change that the server didn't take. */
@get:StringRes
internal val RoomRefusal.word: Int
    get() =
        when (edit) {
            RoomEdit.Rename -> R.string.workspace_chat_not_renamed
            RoomEdit.Close -> R.string.workspace_chat_not_closed
            RoomEdit.Reopen -> R.string.workspace_chat_not_reopened
        }
