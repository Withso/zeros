package build.zeros.session.above

import android.net.Uri
import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.core.ServerValue
import build.zeros.core.send.AttachmentKind
import build.zeros.core.send.MessageContent
import build.zeros.core.send.PromptPart
import build.zeros.core.send.PromptSegment
import build.zeros.core.send.QueueRow
import build.zeros.core.send.QueuedMessage
import build.zeros.core.send.QueuedMessage.State
import build.zeros.core.send.SendProblem
import build.zeros.core.send.SendState
import build.zeros.core.send.WaitReason
import build.zeros.design.ZerosColors
import build.zeros.session.R
import build.zeros.design.R as DesignR

/** What a person can do with the messages that wait. Each is named by its ID. */
public interface QueueActions {
    /** Before all others, and into the turn that runs. */
    public fun sendNow(id: String)

    /** In the message field. Its place in the queue is kept. */
    public fun edit(id: String)

    public fun copy(text: String)

    /** Without a question. [DeletedMessage] has the words that lead back. */
    public fun delete(id: String)

    /** Before the message [before], or to the end without one. */
    public fun move(
        id: String,
        before: String?,
    )

    /** Lets everything go on that waits after a Stop. */
    public fun resume()

    public fun retry(id: String)

    /** Only asks whether it arrived, and never sends it again. */
    public fun check(id: String)

    public fun chooseAgent(id: String)
}

/** What the words of the card need from elsewhere. */
public data class QueueNames(
    /** Who made the workspace. Null as long as that isn't known. */
    val creator: String? = null,
    /** Why the workspace didn't start. */
    val startFailure: String? = null,
    val organization: String = "",
)

/** The words of the notice after [QueueActions.delete]. */
public object DeletedMessage {
    public val words: String
        @Composable @ReadOnlyComposable
        get() = stringResource(R.string.above_queue_deleted)

    public val undo: String
        @Composable @ReadOnlyComposable
        get() = stringResource(R.string.above_queue_undo)
}

@Composable
public fun QueueCard(
    state: SendState,
    /** The keyboard is open. The chat needs the room then, so the card is as low as it can be. */
    isTyping: Boolean,
    isOpen: Boolean,
    /** Opens the list or folds it. An open one stands where the keyboard was. */
    onOpen: (Boolean) -> Unit,
    actions: QueueActions,
    names: QueueNames,
    menu: AboveMenu,
    modifier: Modifier = Modifier,
) {
    val hasNoList = state.isReady && state.rows.isEmpty()
    LaunchedEffect(hasNoList) { if (hasNoList && isOpen) onOpen(false) }
    AbovePlace(state.takeIf { it.rows.isNotEmpty() }, modifier) { shown ->
        FilledCard(shown, isTyping, isOpen, onOpen, actions, names, menu)
    }
}

@Composable
private fun FilledCard(
    state: SendState,
    isTyping: Boolean,
    isOpen: Boolean,
    onOpen: (Boolean) -> Unit,
    actions: QueueActions,
    names: QueueNames,
    menu: AboveMenu,
) {
    val rows = state.shownRows
    val only = rows.singleOrNull()
    val first = rows.minBy { it.reason.rank }
    val isFull = state.isFull && only == null && first.reason.rank >= WaitReason.Paused.rank
    val count = pluralStringResource(R.plurals.above_queue_count, rows.size, rows.size)
    val full = stringResource(R.string.above_queue_full)
    val reason = if (isFull) full else first.reason.words(names, isOneOfSeveral = only == null)
    val automatic = first.reason == WaitReason.Agent || first.reason == WaitReason.Nothing
    // Only Resume acts on the whole queue. An individual problem can belong to a row outside the preview.
    val help = first.help(state.editing)?.takeIf { only != null || it == QueueHelp.Resume }
    val button = help?.let { WaitingButton(stringResource(it.word)) { actions.help(it, first) } }
    val key = listOf(only?.message?.id, help, isOpen)
    if (!isOpen && (!automatic || isFull)) {
        val preview = rows.take(PREVIEW).map { it.message.content.words() }
        val more = rows.size - preview.size
        val words =
            if (more == 0) preview else preview + pluralStringResource(R.plurals.above_queue_more_count, more, more)
        AboveLines(key, announcement = "$count, $reason") {
            key(only?.message?.id) {
                val page =
                    only?.let { row ->
                        val choices = actions.choices(row, state.editing)
                        if (choices.isEmpty()) null else rememberMessageMenu(menu, row, choices)
                    }
                val tap =
                    when {
                        only == null -> {
                            val label = stringResource(R.string.above_queue_open)
                            Modifier.clickable(onClickLabel = label, role = Role.Button) { onOpen(true) }
                        }

                        page != null -> {
                            Modifier.opens(menu, page)
                        }

                        else -> {
                            Modifier
                        }
                    }
                WaitingContent(
                    words = words,
                    line = reason,
                    running = first.reason.runs && !isFull,
                    button = button,
                    isError = first.reason.isWrong,
                    modifier = tap,
                    onHold = page?.let { { menu.page = it } },
                )
            }
        }
        return
    }
    val isLow = isTyping && !isOpen
    CardSurface(key, Modifier, "$count, $reason", liftsRows = true) {
        Box(Modifier.animateContentSize(tween(FOLD))) {
            if (only != null && !isOpen) {
                val more = actions.choices(only, state.editing)
                val end = @Composable {
                    if (more.isNotEmpty()) {
                        MoreButton(rememberMessageMenu(menu, only, more), menu)
                    }
                }
                val words = only.message.content.words()
                if (isLow) {
                    LowLine(
                        words,
                        content = end,
                    )
                } else {
                    ReasonLine(words, reason, only.reason.isWrong, button, content = end)
                }
            } else {
                val label = stringResource(if (isOpen) R.string.above_queue_fold else R.string.above_queue_open)
                val tap = Modifier.clickable(onClickLabel = label, role = Role.Button) { onOpen(!isOpen) }
                val arrow = @Composable { Arrow(isOpen) }
                if (isLow) {
                    val next = stringResource(R.string.above_queue_next, rows.next.content.words())
                    LowLine(count, tap, next, content = arrow)
                } else if (isOpen && !isFull && automatic) {
                    LowLine(count, tap, content = arrow)
                } else {
                    ReasonLine(count, reason, first.reason.isWrong, button, tap, arrow)
                }
            }
        }
        AnimatedVisibility(
            visible = isOpen,
            modifier = Modifier.weight(1f, fill = false),
            enter = fadeIn(tween(FOLD)) + expandVertically(tween(FOLD)),
            exit = fadeOut(tween(FOLD)) + shrinkVertically(tween(FOLD)),
        ) {
            Column {
                HorizontalDivider(thickness = 1.dp, color = ZerosColors.border2)
                QueueList(rows, state.editing, actions, names, menu)
            }
        }
    }
}

/** What waits and why, with the button that helps. */
@Composable
private fun ReasonLine(
    title: String,
    reason: String,
    isWrong: Boolean,
    button: WaitingButton?,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    CardLine(
        title = title,
        modifier = modifier,
        note = reason,
        red = RedPart.Note.takeIf { isWrong },
        titleLines = 1,
        icon = icon(isWrong),
        action = button?.label,
        onAction = { button?.onClick?.invoke() },
        content = content,
    )
}

/** A [CardLine] with its [note] beside the title, where that has the room. */
@Composable
private fun LowLine(
    title: String,
    modifier: Modifier = Modifier,
    note: String? = null,
    content: @Composable () -> Unit,
) {
    val color = ZerosColors.fg3
    if (isLargeType()) {
        CardLine(
            title,
            modifier,
            note = note,
            titleLines = 1,
            noteLines = 1,
            icon = R.drawable.ic_above_clock,
            iconColor = color,
            content = content,
        )
        return
    }
    Row(
        modifier.fillMaxWidth().heightIn(min = 44.dp).padding(start = 14.dp, end = 4.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        Box(Modifier.width(18.dp), Alignment.Center) {
            Icon(painterResource(R.drawable.ic_above_clock), null, Modifier.size(17.dp), color)
        }
        Row(Modifier.weight(1f), Arrangement.spacedBy(6.dp)) {
            Text(
                title,
                Modifier.alignByBaseline(),
                ZerosColors.fg1,
                overflow = TextOverflow.Ellipsis,
                maxLines = 1,
                style = AboveType.line,
            )
            if (note != null) {
                Text(
                    note,
                    Modifier.weight(1f).alignByBaseline(),
                    ZerosColors.fg3,
                    overflow = TextOverflow.Ellipsis,
                    maxLines = 1,
                    style = AboveType.note,
                )
            }
        }
        content()
    }
}

@DrawableRes
private fun icon(isWrong: Boolean): Int = if (isWrong) R.drawable.ic_above_alert else R.drawable.ic_above_clock

/** Up as long as there is something to open. The whole line takes the tap. */
@Composable
private fun Arrow(isOpen: Boolean) {
    val turn by animateFloatAsState(if (isOpen) 0f else 180f, tween(FOLD))
    Box(Modifier.size(36.dp, 44.dp), Alignment.Center) {
        val icon = painterResource(DesignR.drawable.ic_chevron_down)
        Icon(icon, null, Modifier.size(16.dp).rotate(turn), ZerosColors.fg3)
    }
}

// ---- what can be done

/** The one button that a reason brings along. */
internal enum class QueueHelp(
    @param:StringRes val word: Int,
) {
    Resume(R.string.above_queue_resume),
    Check(R.string.above_trouble_check),
    TryAgain(R.string.chat_try_again),
    SendAnyway(R.string.above_queue_send_anyway),
    ChooseAgent(R.string.above_queue_choose_agent),

    /** The same words can't go, however often they are tried. */
    Edit(R.string.above_queue_edit),
}

internal fun QueueRow.help(editing: String?): QueueHelp? = reason.help.takeUnless { message.id == editing }

internal val WaitReason.help: QueueHelp?
    get() =
        when (this) {
            WaitReason.Paused -> QueueHelp.Resume

            WaitReason.Unsure -> QueueHelp.Check

            is WaitReason.Problem -> problem.help

            WaitReason.Nothing, WaitReason.Agent, WaitReason.Workspace, WaitReason.Connection, WaitReason.Update,
            WaitReason.Editing,
            -> null
        }

private val SendProblem.help: QueueHelp?
    get() =
        when (this) {
            SendProblem.NotReceived, SendProblem.NotDelivered, SendProblem.WorkspaceDidNotStart,
            SendProblem.FilesFailed, SendProblem.Refused, SendProblem.FastUnavailable,
            -> QueueHelp.TryAgain

            SendProblem.EarlierVersionArrived -> QueueHelp.SendAnyway

            SendProblem.AgentNotSetUp, SendProblem.OtherAgent -> QueueHelp.ChooseAgent

            SendProblem.TooLarge, SendProblem.HistoryChanged -> QueueHelp.Edit

            // Somebody else has to do something first, or nobody can.
            SendProblem.CreatorNotSetUp, SendProblem.CreatorMissing, SendProblem.SessionDeleted,
            SendProblem.Archived, SendProblem.NoAccess, SendProblem.OnHold,
            -> null
        }

internal fun QueueActions.help(
    help: QueueHelp,
    row: QueueRow,
) {
    val id = row.message.id
    when (help) {
        QueueHelp.Resume -> resume()
        QueueHelp.Check -> check(id)
        QueueHelp.TryAgain, QueueHelp.SendAnyway -> retry(id)
        QueueHelp.ChooseAgent -> chooseAgent(id)
        QueueHelp.Edit -> edit(id)
    }
}

/** It has nothing in its way but the agent at work or the Stop. */
internal val QueueRow.canSendNow: Boolean
    get() =
        message.state == State.Waiting &&
            (reason == WaitReason.Agent || reason == WaitReason.Paused || reason == WaitReason.Nothing)

/** The menu of a message, with only what can be done with it. */
@Composable
@ReadOnlyComposable
internal fun QueueActions.choices(
    row: QueueRow,
    editing: String?,
    issue: String? = null,
): List<AboveChoice> {
    val recovery = row.help(editing)?.takeUnless { it == QueueHelp.Resume }
    val message = row.message
    val id = message.id
    val text = message.content.text
    val problem = (row.reason as? WaitReason.Problem)?.problem
    // On its way, or perhaps there: nothing can be done with it before that is known.
    val isInHand = message.isHere || row.isOnServer
    // The person hears elsewhere that the agent is connected by now.
    val waitsForSomeone =
        problem == SendProblem.AgentNotSetUp || problem == SendProblem.CreatorNotSetUp ||
            problem == SendProblem.CreatorMissing || problem == SendProblem.OnHold
    val retryNote = issue.takeIf { recovery == null }
    // The answer to a plan is no text to be changed, and a chat that is gone takes nothing more.
    val canEdit =
        isInHand && id != editing && message.planReview == null && problem != SendProblem.SessionDeleted &&
            problem != SendProblem.Archived
    return listOfNotNull(
        if (issue != null && recovery != null) {
            AboveChoice(stringResource(recovery.word), note = issue, wrap = true) { help(recovery, row) }
        } else {
            null
        },
        AboveChoice(stringResource(R.string.above_queue_send_now), R.drawable.ic_above_send_now) { sendNow(id) }
            .takeIf { row.canSendNow },
        if (waitsForSomeone) {
            AboveChoice(
                stringResource(R.string.chat_try_again),
                R.drawable.ic_above_retry,
                note = retryNote,
                wrap = retryNote != null,
            ) { retry(id) }
        } else {
            null
        },
        AboveChoice(stringResource(R.string.above_queue_edit), R.drawable.ic_above_pen) { edit(id) }
            .takeIf { canEdit && (issue == null || recovery != QueueHelp.Edit) },
        AboveChoice(stringResource(R.string.chat_copy), R.drawable.ic_above_copy) { copy(text) }
            .takeIf { text.isNotBlank() },
        AboveChoice(stringResource(R.string.above_queue_delete), R.drawable.ic_above_trash, isDanger = true) {
            delete(id)
        }.takeIf { isInHand },
    )
}

// ---- words

/** An archive or a changed history still explains why the words did not go. */
private val SendState.shownRows: List<QueueRow>
    get() =
        rows.map { row ->
            val problem = (row.reason as? WaitReason.Problem)?.problem
            if (row.message.id != editing || problem == SendProblem.Archived || problem == SendProblem.HistoryChanged) {
                row
            } else {
                row.copy(reason = WaitReason.Editing)
            }
        }

/** What "Send now" was said to goes before the first. */
private val List<QueueRow>.next: QueuedMessage
    get() = (find { it.message.joinsTurn } ?: find { it.message.isFirst } ?: first()).message

/** The lowest number is what the person has to know first. */
private val WaitReason.rank: Int
    get() =
        when (this) {
            is WaitReason.Problem, WaitReason.Unsure -> 0
            WaitReason.Editing -> 1
            WaitReason.Paused -> 2
            WaitReason.Connection -> 3
            WaitReason.Update -> 4
            WaitReason.Workspace -> 5
            WaitReason.Agent -> 6
            WaitReason.Nothing -> 7
        }

internal val WaitReason.isWrong: Boolean get() = rank == WaitReason.Unsure.rank

private val WaitReason.runs: Boolean
    get() = this == WaitReason.Workspace || this == WaitReason.Connection || this == WaitReason.Update

@Composable
@ReadOnlyComposable
internal fun WaitReason.words(
    names: QueueNames,
    /** The words stand beside the number of all that wait. */
    isOneOfSeveral: Boolean = false,
): String {
    val one = isOneOfSeveral
    return when (this) {
        WaitReason.Nothing -> {
            stringResource(R.string.above_queue_soon)
        }

        WaitReason.Agent -> {
            stringResource(R.string.above_queue_agent)
        }

        WaitReason.Workspace -> {
            stringResource(R.string.above_queue_workspace)
        }

        WaitReason.Connection -> {
            stringResource(R.string.above_queue_connection)
        }

        WaitReason.Update -> {
            stringResource(R.string.above_queue_update)
        }

        WaitReason.Paused -> {
            stringResource(R.string.above_queue_paused)
        }

        WaitReason.Editing -> {
            stringResource(
                if (one) R.string.above_queue_editing_one else R.string.above_queue_editing,
            )
        }

        WaitReason.Unsure -> {
            stringResource(if (one) R.string.above_queue_unsure_one else R.string.above_queue_unsure)
        }

        is WaitReason.Problem -> {
            words(names, one)
        }
    }
}

@Composable
@ReadOnlyComposable
private fun WaitReason.Problem.words(
    names: QueueNames,
    one: Boolean,
): String {
    val agent = agentName(agent?.let { ServerValue.Known(it) })
    return when (problem) {
        SendProblem.FastUnavailable -> {
            stringResource(R.string.above_queue_fast_unavailable)
        }

        SendProblem.NotReceived, SendProblem.Refused -> {
            stringResource(if (one) R.string.above_queue_not_sent_one else R.string.above_queue_not_sent)
        }

        SendProblem.NotDelivered -> {
            stringResource(if (one) R.string.above_queue_not_delivered_one else R.string.above_queue_not_delivered)
        }

        SendProblem.WorkspaceDidNotStart -> {
            names.startFailure ?: stringResource(R.string.above_trouble_not_started)
        }

        SendProblem.AgentNotSetUp -> {
            stringResource(R.string.above_queue_no_agent, agent)
        }

        SendProblem.CreatorNotSetUp -> {
            val creator =
                names.creator
                    ?.trim()
                    .orEmpty()
                    .ifEmpty { stringResource(R.string.above_trouble_creator) }
            stringResource(R.string.above_trouble_connect, creator, agent)
        }

        SendProblem.CreatorMissing -> {
            stringResource(R.string.above_trouble_creator_missing)
        }

        SendProblem.OtherAgent -> {
            stringResource(R.string.above_queue_other_agent)
        }

        SendProblem.SessionDeleted -> {
            stringResource(R.string.above_queue_chat_deleted)
        }

        SendProblem.Archived -> {
            stringResource(R.string.above_queue_archived)
        }

        SendProblem.NoAccess -> {
            stringResource(R.string.above_queue_no_access)
        }

        SendProblem.OnHold -> {
            stringResource(R.string.above_queue_hold, names.organization)
        }

        SendProblem.HistoryChanged -> {
            stringResource(R.string.above_queue_history_changed)
        }

        SendProblem.TooLarge -> {
            stringResource(if (one) R.string.above_queue_too_large_one else R.string.above_queue_too_large)
        }

        SendProblem.FilesFailed -> {
            stringResource(R.string.above_queue_files)
        }

        SendProblem.EarlierVersionArrived -> {
            stringResource(if (one) R.string.above_queue_earlier_one else R.string.above_queue_earlier)
        }
    }
}

/** One line of what the message says, or of what it brings along. */
@Composable
@ReadOnlyComposable
internal fun MessageContent.words(): String {
    val shown = bubble?.displayText?.ifBlank { null } ?: text
    val line = shown.preview()
    if (line.isNotEmpty()) return line
    val (pictures, others) = files.partition { it.isPicture }
    return filesInWords(pictures.size, others.map { it.name }).ifEmpty { stringResource(R.string.chat_box_words) }
}

/** What a message without words brings along. Empty for nothing. */
@Composable
@ReadOnlyComposable
internal fun filesInWords(
    pictures: Int,
    others: List<String>,
): String {
    val files =
        when (others.size) {
            0 -> null
            1 -> others.single()
            else -> pluralStringResource(R.plurals.above_queue_file_count, others.size, others.size)
        }
    return listOfNotNull(
        pluralStringResource(R.plurals.above_queue_pictures, pictures, pictures).takeIf { pictures > 0 },
        files,
    ).joinToString()
}

private class QueuedFile(
    val name: String,
    val isPicture: Boolean,
)

/** From wherever the message names them. */
private val MessageContent.files: List<QueuedFile>
    get() =
        bubble
            ?.attachments
            .orEmpty()
            .map { QueuedFile(it.name, it.kind == AttachmentKind.Image) }
            .ifEmpty {
                bubble?.segments.orEmpty().filterIsInstance<PromptSegment.Attachment>().map {
                    QueuedFile(it.name, it.kind == AttachmentKind.Image)
                }
            }.ifEmpty {
                parts.mapNotNull { part ->
                    when (part) {
                        is PromptPart.Text -> null
                        is PromptPart.Image -> QueuedFile("", isPicture = true)
                        is PromptPart.Link -> QueuedFile(part.title ?: part.name, isPicture = false)
                        is PromptPart.Resource -> QueuedFile(part.resource.uri.fileName, isPicture = false)
                    }
                }
            }

private val String.fileName: String get() = Uri.decode(trimEnd('/').substringAfterLast('/'))

private const val PREVIEW = 3

/** As the cards come and go. */
private const val FOLD = 120
