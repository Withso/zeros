package build.zeros.android

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.composer.AgentLook
import build.zeros.composer.ComposerHint
import build.zeros.composer.StopLook
import build.zeros.composer.above.ComposerAbove
import build.zeros.composer.above.ComposerPill
import build.zeros.composer.field.ComposerField
import build.zeros.composer.field.WaitingTiles
import build.zeros.composer.over.ComposerOver
import build.zeros.core.CloudFailure
import build.zeros.core.Organization
import build.zeros.core.composer.OfferedAgents
import build.zeros.core.composer.written
import build.zeros.core.create.CreateStage
import build.zeros.core.create.PendingCreate
import build.zeros.core.create.canMoveToDraft
import build.zeros.core.home.OrganizationHome
import build.zeros.core.send.SendQueue
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosPill
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.SessionFrame
import build.zeros.session.SessionTitle
import build.zeros.session.above.WaitingButton
import build.zeros.session.above.WaitingCard
import kotlinx.coroutines.delay
import java.time.Clock
import build.zeros.home.R as HomeR

@Composable
internal fun PendingScreen(
    home: OrganizationHome,
    organization: Organization,
    editor: PendingEditor,
    item: PendingCreate,
    clock: Clock,
    draftFree: Boolean,
    back: () -> Unit,
) {
    val field = editor.field
    var offered by remember(home) { mutableStateOf(OfferedAgents.State()) }
    var reload by remember(home) { mutableStateOf(0) }
    LaunchedEffect(home, reload) {
        offered = offered.copy(isLoading = true)
        offered =
            try {
                val options = home.createCatalog.agents(home.viewerId, home.createSources())
                OfferedAgents.State(options.copy(agents = options.offered))
            } catch (_: CloudFailure) {
                offered.copy(isLoading = false, hasFailed = true)
            }
    }
    LaunchedEffect(item.problem, item.stage) {
        if (item.canMoveToDraft && item.workspaceId == null) editor.refused()
    }
    val held = item.messages.isEmpty()
    val waits = item.stage == CreateStage.Waiting
    val canStop = !item.stopped && (item.active || item.stage == CreateStage.Unknown)
    val canMove = item.nothingMade && draftFree
    var menu by remember(item.id, canStop, canMove) { mutableStateOf<Unit?>(null) }
    val canSend =
        !editor.sending && !item.stopped && item.stage != CreateStage.Failed && item.messages.size < SendQueue.LIMIT &&
            organization.workspaceCapabilities.cloud && !organization.isViewOnly
    DisposableEffect(field, home, canStop, canMove, canSend) {
        field.onSend = {
            if (canSend && menu == null && !field.isCovered) editor.send(home)
        }
        field.onStop = editor::stop
        field.onReload = { reload++ }
        onDispose {
            field.onSend = {}
            field.onStop = null
            field.onReload = {}
        }
    }
    val agent =
        AgentLook(
            offered,
            field.current.choice,
            keeps =
                item.messages
                    .firstOrNull()
                    ?.field
                    ?.choice
                    ?.agent,
            showsMode = false,
        )
    val look =
        field.look(agent, canSend).copy(
            hint = ComposerHint.FollowUp,
            stop =
                when {
                    editor.stopping -> StopLook.Stopping
                    !held && !waits && item.active && canStop -> StopLook.Ready
                    else -> null
                },
        )
    val state = field.state
    LaunchedEffect(editor) { if (held) state.write() }
    field.DropTarget {
        SessionFrame(
            title =
                SessionTitle(
                    stringResource(HomeR.string.creating_title),
                    item.selection.project
                        ?.name
                        .orEmpty()
                        .withShortWords(),
                ),
            onBack = back,
            onSessions = null,
            onMore =
                if (canStop || canMove) {
                    { menu = Unit }
                } else {
                    null
                },
            isCovered = field.isCovered || menu != null,
            notice =
                when {
                    editor.failed -> {
                        {
                            ZerosPill(
                                stringResource(HomeR.string.create_save_failed),
                                action = stringResource(HomeR.string.home_try_again),
                                onClick = editor::save,
                            )
                        }
                    }

                    look.notice != null -> {
                        { ComposerPill(checkNotNull(look.notice), field) }
                    }

                    waits -> {
                        { ZerosPill(stringResource(HomeR.string.home_notice_offline)) }
                    }

                    else -> {
                        null
                    }
                },
            above = {
                if (look.problem != null) {
                    ComposerAbove(look, field, field.dictation)
                } else {
                    StartingCard(item, clock, editor, draftFree)
                }
            },
            field = { ComposerField(look, state, field, field.dictation) },
            low = { state.photosHeight },
            isWriting = state.isFocused,
            over = {
                ComposerOver(look, state, field)
                ZerosMenu(
                    page = menu,
                    name = { stringResource(HomeR.string.creating_title) },
                    onPage = { menu = it },
                    hasChecks = { false },
                ) {
                    if (canStop) {
                        ZerosMenuItem(stringResource(R.string.creating_stop), {
                            menu = null
                            editor.stop()
                        })
                    } else if (canMove) {
                        ZerosMenuItem(stringResource(R.string.creating_restore), {
                            menu = null
                            editor.recover()
                        })
                    }
                }
            },
        ) {}
    }
}

@Composable
private fun StartingCard(
    item: PendingCreate,
    clock: Clock,
    editor: PendingEditor,
    draftFree: Boolean,
) {
    val seconds by produceState(0L, item.startedAt, item.active, clock) {
        while (item.active) {
            value = (clock.millis() - item.startedAt).coerceAtLeast(0) / 1000
            delay(1000)
        }
    }
    val time = "${seconds / 60}:${(seconds % 60).toString().padStart(2, '0')}"
    val checking = item.stage == CreateStage.Unknown || (item.stopped && !item.nothingMade)
    val failed = item.stage == CreateStage.Failed
    val line =
        when {
            item.nothingMade -> stringResource(R.string.creating_stopped)
            checking -> stringResource(R.string.creating_unknown)
            failed -> stringResource(R.string.creating_failure)
            item.stage == CreateStage.Waiting -> stringResource(R.string.creating_wait)
            item.stage == CreateStage.Preparing -> stringResource(R.string.creating_preparing, time)
            item.stage == CreateStage.Longer || seconds >= 90 -> stringResource(R.string.creating_longer, time)
            else -> stringResource(R.string.creating_workspace, time)
        }
    val closed = item.canMoveToDraft
    val button =
        when {
            item.active -> null
            closed -> R.string.creating_restore.takeIf { draftFree }
            item.nothingMade -> R.string.creating_again
            checking -> R.string.creating_check
            failed -> HomeR.string.home_try_again
            else -> null
        }
    if (item.messages.isEmpty() && item.active && item.stage == CreateStage.Creating && seconds < 90) {
        Box(Modifier.fillMaxWidth().padding(bottom = 8.dp), Alignment.Center) {
            Row(
                Modifier.background(ZerosColors.bg2, CircleShape).padding(horizontal = 16.dp, vertical = 10.dp),
                Arrangement.spacedBy(8.dp),
                Alignment.CenterVertically,
            ) {
                ZerosLoader(size = 15.dp, color = ZerosColors.fg2)
                Text(
                    stringResource(R.string.creating_only),
                    Modifier.weight(1f, fill = false),
                    color = ZerosColors.fg1,
                    style = ZerosType.text,
                )
                Text(time, color = ZerosColors.fg3, style = ZerosType.text, softWrap = false)
            }
        }
    } else {
        WaitingCard(
            words =
                item.messages
                    .lastOrNull()
                    ?.field
                    ?.words
                    ?.written
                    .orEmpty(),
            line = line,
            running = item.active,
            isError = failed,
            button = button?.let { WaitingButton(stringResource(it), if (closed) editor::recover else editor::retry) },
        ) {
            item.messages.forEachIndexed { index, message ->
                if (message.field.tiles.isNotEmpty()) WaitingTiles(message.field.tiles)
                if (index == item.messages.lastIndex) return@forEachIndexed
                val words = message.field.words.written
                if (words.isNotEmpty()) {
                    Text(
                        words.take(300).withShortWords(),
                        color = ZerosColors.fg1,
                        style = ZerosType.body,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}
