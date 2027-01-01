package build.zeros.android.share

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import build.zeros.composer.Composers
import build.zeros.composer.share.ShareChats
import build.zeros.composer.share.ShareScreen
import build.zeros.composer.share.SharedLook
import build.zeros.core.Placement
import build.zeros.core.WorkspaceAddress
import build.zeros.core.composer.ChatPicker
import build.zeros.core.composer.WritableChats
import build.zeros.core.home.AccountHome
import build.zeros.core.home.AccountPlace
import build.zeros.core.home.RowAge
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.RoomState
import build.zeros.design.ZerosColors
import build.zeros.home.create.NewSessions
import build.zeros.home.letters
import build.zeros.home.words
import java.time.ZonedDateTime
import build.zeros.session.R as SessionR

/** The screens of an account, [content], and over them the choice of a chat for what another app shares. */
@Composable
fun ShareOver(
    share: ShareIn,
    home: AccountHome,
    composers: () -> Composers,
    /** To the other app. */
    onLeave: () -> Unit,
    clock: () -> ZonedDateTime = ZonedDateTime::now,
    sessions: NewSessions? = null,
    content: @Composable () -> Unit,
) {
    val arrival by share.arrival.collectAsState()
    val shared by share.sharing.look.collectAsState()
    val named by share.named.collectAsState()
    val place by home.place.collectAsState()
    val inside = place as? AccountPlace.Inside
    LaunchedEffect(arrival, home, place, sessions) {
        val request = arrival ?: return@LaunchedEffect
        if (sessions != null && inside != null) share.deliver(request, home, sessions)
    }
    val currentComposers by rememberUpdatedState(composers)
    LaunchedEffect(share, home, named) { named?.let { share.find(it, home, currentComposers()) } }

    // Without an organization there are no chats, and the screens below say what to do about that.
    val isOver = (shared != null || named != null) && (inside != null || place == AccountPlace.Opening)
    val focus = LocalFocusManager.current
    LaunchedEffect(isOver) { if (isOver) focus.clearFocus() }
    Box {
        Box(if (isOver) Modifier.clearAndSetSemantics {} else Modifier) { content() }
        if (!isOver) return@Box
        Box(
            Modifier
                .fillMaxSize()
                .background(ZerosColors.bg1)
                // Nothing below it feels a touch.
                .pointerInput(Unit) {},
        ) {
            val look = shared
            // The chat that was tapped opens in a moment, so there is nothing to choose.
            if (look != null && named == null && inside != null) {
                key(inside.home) {
                    val newSession =
                        if (sessions != null && inside.eligible) {
                            { share.chooseSession(home) }
                        } else {
                            null
                        }
                    Choice(look, share, inside, currentComposers(), onLeave, clock, newSession)
                }
            }
        }
        // After the screens below, so this one comes first.
        key(inside?.home) {
            BackHandler {
                share.close()
                onLeave()
            }
        }
    }
}

@Composable
private fun Choice(
    look: SharedLook,
    share: ShareIn,
    inside: AccountPlace.Inside,
    composers: Composers,
    onLeave: () -> Unit,
    clock: () -> ZonedDateTime,
    onNewSession: (() -> Unit)?,
) {
    val home = inside.home
    val picker = remember(home) { ChatPicker(home) }
    val full by share.full.collectAsState()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val chats =
        if (inside.eligible) {
            picker.chats.collectAsState(WritableChats(isBusy = true)).value
        } else {
            WritableChats(groups = emptyList())
        }
    ShareScreen(
        shared = look,
        onNewSession = onNewSession,
        sessionFull = full,
        chats = chats.shown(home.organizationId, clock()),
        onClose = {
            share.close()
            onLeave()
        },
        onPick = { share.give(it, home, composers) },
        onSearch = picker::search,
        onTryAgain = picker::again,
        follow = { chat ->
            lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                home.rooms.open(chat.workspace.workspaceId).follow(chat.chatId)
            }
        },
    )
}

@Composable
private fun WritableChats.shown(
    organizationId: String,
    now: ZonedDateTime,
) = ShareChats(
    groups =
        groups?.map { (workspace, chats) ->
            ShareChats.Group(
                workspace = WorkspaceAddress(Placement.Cloud, organizationId, workspace.id),
                name = workspace.displayName,
                chats = chats.map { it.shown(now) },
            )
        },
    hasFailed = hasFailed,
    isBusy = isBusy,
)

@Composable
private fun Room.shown(now: ZonedDateTime) =
    ShareChats.Chat(
        id = id,
        title = title ?: stringResource(SessionR.string.session_new_chat),
        line = line,
        time = at?.let { RowAge.short(it, now.toInstant(), now.zone).letters() },
        spokenTime = at?.let { RowAge.long(it, now.toInstant(), now.zone).words() },
        sign =
            when (state) {
                RoomState.Working -> ShareChats.Sign.Working
                RoomState.NeedsYou -> ShareChats.Sign.NeedsYou
                RoomState.Done, RoomState.Read -> ShareChats.Sign.Quiet
            },
    )
