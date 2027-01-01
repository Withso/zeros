package build.zeros.session.above

import android.text.format.DateFormat
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.known
import build.zeros.core.trouble.LostWork
import build.zeros.core.trouble.Trouble
import build.zeros.core.trouble.Trouble.Action
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.session.R
import java.time.Instant
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter

/** What the words of a [Trouble] need from elsewhere. Null as long as it isn't known. */
public data class TroubleNames(
    /** What the person wrote in the message that couldn't go. The card is about that message then. */
    val message: String? = null,
    /** Who made the workspace. */
    val creator: String? = null,
    /** As the model menu calls it. */
    val model: String? = null,
    /** Why the workspace didn't start. */
    val startFailure: String? = null,
)

/**
 * What went wrong, above the message field. [Trouble.CloudIsOff] has no card: there is no field then, and
 * [AboveNotice.CloudIsOff] says it.
 */
@Composable
public fun TroubleCard(
    trouble: Trouble,
    onAction: (Action) -> Unit,
    modifier: Modifier = Modifier,
    names: TroubleNames = TroubleNames(),
    /** What can be done with the message of [TroubleNames.message]. */
    more: List<AboveChoice> = emptyList(),
    /** Shows [more]. */
    menu: AboveMenu? = null,
    waitingCount: Int = 0,
    onWaiting: (() -> Unit)? = null,
    /** In the time zone of the phone. */
    clock: () -> ZonedDateTime = ZonedDateTime::now,
) {
    if (trouble is Trouble.WorkLost) {
        WorkLostCard(trouble, onAction, modifier, clock, waitingWords(waitingCount))
        return
    }
    // A tool holds nothing up for long, so it isn't red. It is the only one a person puts away.
    val isTool = trouble is Trouble.ToolSignIn
    val action = trouble.actions.firstOrNull { it != Action.Dismiss }
    val words =
        if (action == Action.NewChat && waitingCount > 0) {
            TroubleWords(stringResource(R.string.chat_cannot_continue))
        } else {
            trouble.words(names, clock) ?: return
        }
    val label =
        when {
            action == null -> {
                null
            }

            trouble is Trouble.TooLong && trouble.failed && action == Action.Compact -> {
                stringResource(
                    R.string.chat_try_again,
                )
            }

            trouble is Trouble.UsageLimit && trouble.canPlan -> {
                stringResource(R.string.above_trouble_continue_then)
            }

            trouble is Trouble.UsageLimit && trouble.until != null -> {
                Action.Continue.word
            }

            else -> {
                action.word
            }
        }
    val note = if (isTool) words.note else waitingWords(waitingCount) ?: words.note
    AboveLines(trouble, modifier, listOfNotNull(words.title, note).joinToString()) {
        if (waitingCount == 0 && words.isOfMessage && names.message != null) {
            CardLine(
                title = names.message,
                note = words.alone,
                red = RedPart.Note,
                titleLines = 1,
                icon = R.drawable.ic_above_alert,
                action = label,
                onAction = { action?.let(onAction) },
                content = menu?.takeIf { more.isNotEmpty() }?.let { { MoreButton(more, it) } },
            )
        } else {
            CardLine(
                title = words.title,
                modifier =
                    if (onWaiting != null && waitingCount > 0 && !isTool) {
                        Modifier.clickable(
                            role = Role.Button,
                            onClickLabel = stringResource(R.string.above_queue_open),
                            onClick = onWaiting,
                        )
                    } else {
                        Modifier
                    },
                note = note,
                red = if (isTool) null else RedPart.Title,
                action = label,
                actionSelected = (trouble as? Trouble.UsageLimit)?.takeIf { it.canPlan }?.planned,
                onAction = { action?.let(onAction) },
                onClose = if (isTool) ({ onAction(Action.Dismiss) }) else null,
            )
        }
    }
}

/** It is rare and must not be overlooked, so it has a title and words of its own, and stays until "Got it". */
@Composable
private fun WorkLostCard(
    trouble: Trouble.WorkLost,
    onAction: (Action) -> Unit,
    modifier: Modifier,
    clock: () -> ZonedDateTime,
    waiting: String?,
) {
    val time = trouble.stoppedAt?.let { time(it, clock(), "MMMd") }
    val isBackup = trouble.restored.known == LostWork.Restored.Earlier
    val title = stringResource(R.string.above_trouble_work_lost)
    val note =
        when {
            isBackup && time != null -> stringResource(R.string.above_trouble_work_backup_after, time)
            isBackup -> stringResource(R.string.above_trouble_work_backup)
            time != null -> stringResource(R.string.above_trouble_work_gone_before, time)
            else -> stringResource(R.string.above_trouble_work_gone)
        }
    AboveCard(
        key = trouble,
        modifier = modifier,
        announcement = title,
        foot = {
            val word = stringResource(R.string.above_trouble_got_it)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                LineButton(word, { onAction(Action.Dismiss) }, primary = true)
            }
        },
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(title, Modifier.semantics { heading() }, ZerosColors.redText, style = AboveType.strongLine)
            Text(
                listOfNotNull(waiting, note).joinToString("\n"),
                color = ZerosColors.fg2,
                style = ZerosType.small,
            )
        }
    }
}

/** What a card says. */
private class TroubleWords(
    val title: String,
    val note: String? = null,
    /** It holds a message up, which then stands in the card itself. */
    val isOfMessage: Boolean = false,
    /** For the one line below that message. */
    val alone: String = title,
)

@Composable
private fun Trouble.words(
    names: TroubleNames,
    clock: () -> ZonedDateTime,
): TroubleWords? =
    when (this) {
        is Trouble.StoppedWorking -> {
            val note = words ?: stringResource(R.string.above_trouble_stopped_note)
            TroubleWords(stringResource(R.string.above_trouble_stopped), note)
        }

        is Trouble.NotDelivered -> {
            TroubleWords(stringResource(R.string.above_trouble_not_delivered))
        }

        is Trouble.UsageLimit -> {
            TroubleWords(stringResource(R.string.above_trouble_limit), until?.let { again(it, clock()) })
        }

        is Trouble.SignedOut -> {
            signedOut(names)
        }

        is Trouble.ModelUnavailable -> {
            val name = names.model?.short
            val unknown = stringResource(R.string.above_trouble_model_unknown)
            TroubleWords(if (name == null) unknown else stringResource(R.string.above_trouble_model, name))
        }

        is Trouble.TooLong -> {
            val title = if (failed) R.string.above_compact_failed else R.string.above_trouble_too_long
            TroubleWords(stringResource(title))
        }

        is Trouble.CutOff -> {
            TroubleWords(stringResource(R.string.above_trouble_cut_off))
        }

        is Trouble.FellAsleep -> {
            TroubleWords(stringResource(R.string.above_trouble_asleep))
        }

        is Trouble.StoppedAnswering -> {
            TroubleWords(stringResource(R.string.above_trouble_silent))
        }

        is Trouble.ChatLost -> {
            val note = stringResource(R.string.above_trouble_chat_lost_note)
            TroubleWords(stringResource(R.string.above_trouble_chat_lost), note)
        }

        is Trouble.CreatorMissing -> {
            TroubleWords(stringResource(R.string.above_trouble_creator_missing), isOfMessage = true)
        }

        is Trouble.DidNotStart -> {
            val title = names.startFailure ?: stringResource(R.string.above_trouble_not_started)
            if (canRecover || names.startFailure != null) {
                TroubleWords(title, isOfMessage = true)
            } else {
                val new = stringResource(R.string.above_trouble_not_started_new)
                TroubleWords(title, new, isOfMessage = true, stringResource(R.string.above_trouble_not_started_ever))
            }
        }

        is Trouble.ToolSignIn -> {
            val name = tool?.short
            val unknown = stringResource(R.string.above_trouble_tool_unknown)
            TroubleWords(
                title = if (name == null) unknown else stringResource(R.string.above_trouble_tool, name),
                note = if (isWaiting) stringResource(R.string.above_trouble_tool_waits) else null,
            )
        }

        is Trouble.WorkLost, Trouble.CloudIsOff -> {
            null
        }
    }

@Composable
@ReadOnlyComposable
private fun Trouble.SignedOut.signedOut(names: TroubleNames): TroubleWords {
    val agent = agentName(agent)
    return when {
        login == Trouble.Login.Creators -> {
            val creator = names.creator?.short ?: stringResource(R.string.above_trouble_creator)
            TroubleWords(stringResource(R.string.above_trouble_connect, creator, agent), isOfMessage = true)
        }

        needsVerification -> {
            val note = stringResource(R.string.above_trouble_verify_note)
            TroubleWords(stringResource(R.string.above_trouble_verify, agent), note)
        }

        else -> {
            // Whose login it is decides where someone signs in, so nothing is said before that is known.
            val note = login?.let { stringResource(R.string.above_trouble_signed_out_note) }
            TroubleWords(stringResource(R.string.above_trouble_signed_out, agent), note)
        }
    }
}

private val Action.word: String?
    @Composable
    @ReadOnlyComposable
    get() =
        when (this) {
            // For the person, a workspace that starts once more is one more try.
            Action.TryAgain, Action.Start, Action.Recover -> stringResource(R.string.chat_try_again)

            Action.Continue -> stringResource(R.string.above_trouble_continue)

            Action.ChooseModel -> stringResource(R.string.above_trouble_choose_model)

            Action.Compact -> stringResource(R.string.above_trouble_compact)

            Action.SignIn -> stringResource(R.string.above_trouble_sign_in)

            Action.NewChat -> stringResource(R.string.session_new_chat)

            Action.Dismiss -> null
        }

/** The agents under the names they have everywhere in Zeros. */
@Composable
@ReadOnlyComposable
internal fun agentName(agent: ServerValue<AgentId>?): String =
    stringResource(
        when (agent?.known) {
            AgentId.Claude -> R.string.above_agent_claude
            AgentId.Codex -> R.string.above_agent_codex
            AgentId.Cursor -> R.string.above_agent_cursor
            null -> R.string.above_agent_unknown
        },
    )

/** Null once it has passed. */
@Composable
@ReadOnlyComposable
private fun again(
    at: Instant,
    now: ZonedDateTime,
): String? {
    val then = at.atZone(now.zone)
    return when {
        !then.isAfter(now) -> {
            null
        }

        then.toLocalDate() == now.toLocalDate() -> {
            stringResource(R.string.above_trouble_limit_today, time(at, now))
        }

        // From a week on, a weekday is no longer one certain day.
        then.toLocalDate() < now.toLocalDate().plusDays(DAYS) -> {
            stringResource(R.string.above_trouble_limit_day, time(at, now, "EEEE"))
        }

        else -> {
            stringResource(R.string.above_trouble_limit_day, time(at, now, "MMMd"))
        }
    }
}

/** "4:00 PM" or "16:00", as the phone is set, with the [day] before it if one is asked for. */
@Composable
@ReadOnlyComposable
private fun time(
    at: Instant,
    now: ZonedDateTime,
    day: String = "",
): String {
    val locale = LocalConfiguration.current.locales[0]
    val hours = if (DateFormat.is24HourFormat(LocalContext.current)) "Hm" else "hma"
    val pattern = DateFormat.getBestDateTimePattern(locale, day + hours)
    return DateTimeFormatter.ofPattern(pattern, locale).format(at.atZone(now.zone))
}

/** Only a name may be cut, and the words around it stay whole. */
private val String.short: String
    get() {
        val name = trim()
        if (name.codePointCount(0, name.length) <= NAME) return name
        return name.take(name.offsetByCodePoints(0, NAME)).trimEnd() + "…"
    }

private const val NAME = 24
private const val DAYS = 7L
