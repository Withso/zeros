package build.zeros.session

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import build.zeros.composer.above.ComposerAbove
import build.zeros.composer.above.LocalWorkspaceSleep
import build.zeros.composer.above.WakeRow
import build.zeros.core.above.DeskState
import build.zeros.core.asks.ViewerAsk
import build.zeros.core.rooms.SetupRun
import build.zeros.core.send.SendState
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.ZerosWorkingMark
import build.zeros.session.above.AboveCard
import build.zeros.session.above.BackgroundPill
import build.zeros.session.above.Pill
import build.zeros.session.above.PillRow
import build.zeros.session.above.PlanHint
import build.zeros.session.above.QueueCard
import build.zeros.session.above.QueueNames
import build.zeros.session.above.QueuePill
import build.zeros.session.above.ReviewPill
import build.zeros.session.above.SessionPill
import build.zeros.session.above.ViewerCard
import build.zeros.session.above.hasWakeRow
import build.zeros.session.above.layoutAbove
import build.zeros.session.above.queueArrival
import build.zeros.session.chat.ChatBackground
import build.zeros.session.chat.OpenedChat
import build.zeros.session.chat.ToEnd
import build.zeros.session.workspace.WorkspaceDesk
import build.zeros.session.workspace.counting
import build.zeros.session.workspace.review
import build.zeros.session.workspace.startFailure
import java.time.Clock
import build.zeros.composer.R as ComposerR

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun SessionAbove(
    around: WorkspaceDesk,
    chat: OpenedChat,
    field: SessionField?,
    archived: SessionQueue?,
    sending: SendState,
    viewer: ViewerAsk?,
    visible: Boolean,
) {
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    val active =
        visible && lifecycle.isAtLeast(Lifecycle.State.STARTED) && !around.isCovered && field?.isCovered != true &&
            archived?.above?.menu?.isOpen != true && chat.stack.all.isEmpty() && !chat.held.isMenuOpen
    val background = chat.page?.background?.takeUnless { it.isEmpty }
    var expanded by rememberSaveable(chat.id) { mutableStateOf(false) }
    var setupOpen by rememberSaveable { mutableStateOf(false) }
    val setups =
        around.around
            ?.setups
            ?.collectAsState()
            ?.value
            .orEmpty()
    val runs =
        setups.mapNotNull {
            key(it) {
                it.state
                    .collectAsState()
                    .value
                    .takeIf { state -> state.needsCard }
            }
        }
    val setup = runs.firstOrNull { it.run?.state == SetupRun.State.Running }
    val sleep = LocalWorkspaceSleep.current
    val look = field?.look
    val composer = field?.composer
    val above = field?.cards?.above ?: archived?.above
    val desk = field?.desk ?: if (archived == null) DeskState() else DeskState(send = sending)
    val wake =
        sleep
            ?.button
            ?.collectAsState()
            ?.value
            ?.takeIf { field != null && desk.hasWakeRow(it) }
    val typing = composer?.state?.run { isFocused || hasPhotos } == true || WindowInsets.isImeVisible
    val hasField = field != null && visible && !field.isHidden()
    val layout =
        desk.layoutAbove(
            isNotSaved = above?.isNotSaved == true,
            viewer = viewer != null,
            list = hasField && look?.list != null,
            problem = hasField && look?.problem != null,
            failedSetup =
                (setupOpen && runs.size > 1 && !typing) || runs.any { it.run?.state != SetupRun.State.Running },
            setup = setup != null,
            background = background != null,
            expanded = expanded,
            queueOpen = above?.isQueueOpen == true,
            wake = wake,
            limit = hasField && look?.planHint != null,
            typing = typing,
            review =
                visible && !around.isAgentWorking && !desk.send.canStop && !desk.isCloudOff &&
                    around.rights?.isArchived == false,
        )
    LaunchedEffect(above, desk.send.isReady, desk.send.rows.isEmpty(), background == null) {
        if (desk.send.isReady && desk.send.rows.isEmpty()) above?.isQueueOpen = false
        if (background == null) expanded = false
    }
    LaunchedEffect(runs.size) { if (runs.size < 2) setupOpen = false }
    val arrival = Modifier.queueArrival(above, active, SessionPill.Queue in layout.pills, desk.send.rows)
    val card = layout.card
    val place = chat.reading
    if (card != null && place?.isAway == true) {
        Box(Modifier.fillMaxWidth(), Alignment.CenterEnd) { ToEnd(place) }
    }
    field?.Show(card, active)
    when (card) {
        AboveCard.Viewer -> {
            if (viewer != null) ViewerCard(viewer)
        }

        AboveCard.Composer -> {
            if (look != null && composer != null) {
                Box {
                    // ComposerAbove includes the gap below the card, where a drag still belongs to the chat.
                    Spacer(Modifier.matchParentSize().padding(bottom = 6.dp).pointerInput(Unit) {})
                    ComposerAbove(look, composer, composer.dictation)
                }
            }
        }

        AboveCard.Setup -> {
            BackHandler(active && setupOpen) { setupOpen = false }
            val count = desk.send.rows.size
            if (count == 0 || above == null) {
                around.Cards()
            } else {
                around.Cards {
                    Box(
                        Modifier.heightIn(min = 48.dp).clickable(
                            role = Role.Button,
                            onClickLabel = stringResource(R.string.above_queue_open),
                        ) {
                            field?.cards?.stopWriting()
                            above.isQueueOpen = true
                        },
                        contentAlignment = Alignment.CenterStart,
                    ) {
                        Text(
                            pluralStringResource(R.plurals.session_waiting, count, count),
                            color = ZerosColors.fg3,
                            style = ZerosType.note,
                        )
                    }
                }
            }
        }

        AboveCard.Background -> {
            BackHandler(active) { expanded = false }
            ChatBackground(chat, Modifier.padding(bottom = 6.dp)) { expanded = false }
        }

        AboveCard.Wake -> {
            if (wake != null) WakeRow(wake, startFailure(), sleep::start)
        }

        AboveCard.Queue -> {
            if (above?.isQueueOpen == true) BackHandler(active) { above.isQueueOpen = false }
            if (archived != null) {
                QueueCard(
                    state = sending,
                    isTyping = false,
                    isOpen = archived.above.isQueueOpen,
                    onOpen = { archived.above.isQueueOpen = it },
                    actions = archived,
                    names = QueueNames(),
                    menu = archived.above.menu,
                )
            }
        }

        null -> {
            PillRow(place) {
                for (pill in layout.pills) {
                    key(pill) {
                        when (pill) {
                            SessionPill.Background -> {
                                if (background != null) {
                                    BackgroundPill(background) {
                                        above?.isQueueOpen = false
                                        expanded = true
                                    }
                                }
                            }

                            SessionPill.Queue -> {
                                QueuePill(desk.send.rows.size, arrival) {
                                    expanded = false
                                    above?.isQueueOpen = true
                                    field?.cards?.stopWriting()
                                }
                            }

                            SessionPill.Limit -> {
                                look?.planHint?.let { if (composer != null) PlanHint(it, composer, active) }
                            }

                            SessionPill.Setup -> {
                                setup?.run?.let { run ->
                                    SetupPill(run, setup.rights?.mayWrite == true) {
                                        if (runs.size > 1) setupOpen = true else around.showSetup(run.repository)
                                    }
                                }
                            }

                            SessionPill.Wake -> {
                                if (sleep != null) {
                                    Pill(sleep::start, inset = 17.dp) {
                                        Text(
                                            stringResource(ComposerR.string.composer_wake),
                                            color = ZerosColors.fg1,
                                            fontWeight = FontWeight.Medium,
                                            style = ZerosType.text,
                                        )
                                    }
                                }
                            }

                            SessionPill.Review -> {
                                around.review(active)?.let {
                                    ReviewPill(it, layout.pills.size == 2, around::openWorkspaceStatus)
                                }
                            }
                        }
                    }
                }
            }
        }

        else -> {}
    }
}

@Composable
private fun SetupPill(
    run: SetupRun,
    mayWrite: Boolean,
    open: () -> Unit,
) {
    Pill(open.takeIf { mayWrite }) {
        ZerosWorkingMark("setup", size = 15.dp)
        Text(stringResource(R.string.session_setup), color = ZerosColors.fg1, style = ZerosType.text)
        run.startedAt?.let {
            Text(counting(it, Clock.systemDefaultZone()), color = ZerosColors.fg3, style = ZerosType.text)
        }
    }
}
