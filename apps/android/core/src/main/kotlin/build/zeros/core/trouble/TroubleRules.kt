package build.zeros.core.trouble

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAccess
import build.zeros.core.WorkspaceState
import build.zeros.core.chat.Transcript
import build.zeros.core.home.isAtRest
import build.zeros.core.home.machineFailed
import build.zeros.core.known
import build.zeros.core.live.LiveState
import build.zeros.core.trouble.Trouble.Action
import java.time.Instant
import java.time.OffsetDateTime
import java.time.format.DateTimeParseException

/** All that [trouble] decides from. What is null, or left out, isn't known. */
public data class TroubleFacts(
    /** The id of this account's user. */
    val viewerId: String,
    val transcript: Transcript? = null,
    val live: LiveState? = null,
    val workspace: Workspace? = null,
    /** `recoverable` of the workspace. */
    val isRecoverable: Boolean = false,
    val lostWork: LostWork? = null,
    /** The latest messages that still belong to the chat, as they were sent, and not from before [transcript]. */
    val ends: List<TurnEnd> = emptyList(),
    /** The agents that have a login, as `agent-options` says. */
    val availableAgents: Set<AgentId> = emptySet(),
    /** Someone turned cloud workspaces off for the organization. */
    val isCloudOff: Boolean = false,
    /** The turns this phone sent a Stop for. */
    val stoppedHere: Set<String> = emptySet(),
    /** The [Trouble.Dismissible.key] of what the person put away in this chat. */
    val dismissed: Set<String> = emptySet(),
    val canCompact: Boolean? = null,
)

/**
 * The one trouble to show, or null. First what holds for the whole workspace, then a tool that the running turn needs,
 * then how the newest turn ended. The sender's phone shows messages that didn't go through by itself.
 */
public fun trouble(facts: TroubleFacts): Trouble? = TroubleRules(facts).first()

/** A time as the server writes it. */
internal fun instant(text: String?): Instant? =
    try {
        text?.let { OffsetDateTime.parse(it).toInstant() }
    } catch (_: DateTimeParseException) {
        null
    }

private class TroubleRules(
    private val facts: TroubleFacts,
) {
    private val workspace = facts.workspace
    private val turn: TurnRecord? by lazy(LazyThreadSafetyMode.NONE) { facts.transcript?.let(TurnRecord::latest) }
    private val turnEnd: TurnEnd? get() = facts.ends.lastOrNull { it.messageId == turn?.id }

    /** A message after [turn] that the transcript doesn't have, because it waits or never ran. */
    private val newerEnd: TurnEnd?
        get() =
            facts.ends.lastOrNull()?.takeUnless { end ->
                end.messageId == turn?.id ||
                    facts.transcript
                        ?.messages
                        .orEmpty()
                        .any { it.id == end.messageId }
            }

    private val canSend: Boolean =
        workspace?.access(facts.viewerId)?.let { it is WorkspaceAccess.Available && it.canExecute } != false

    fun first(): Trouble? =
        when {
            facts.isCloudOff -> Trouble.CloudIsOff
            isPutAway -> null
            else -> didNotStart() ?: workLost() ?: fellAsleep() ?: ofChat()
        }

    /** Whatever its machine says then. */
    private val isPutAway: Boolean
        get() =
            workspace?.archivedAt != null ||
                workspace?.state?.known.let { it == WorkspaceState.Deleting || it == WorkspaceState.Deleted }

    private fun didNotStart(): Trouble? {
        if (workspace == null) return null
        val last = newerEnd ?: turnEnd
        if (workspace.machineFailed) {
            val start =
                when {
                    facts.isRecoverable -> Action.Recover
                    workspace.errorCode in STARTABLE -> Action.Start
                    else -> null
                }
            val unsent = last?.takeIf { it.state.known == TurnEnd.State.Cancelled && it.startFailed }
            return Trouble.DidNotStart(start != null, unsent?.messageId, sending(start))
        }
        // The message woke the workspace, so one that stopped again since then has failed to start. The server puts
        // such a workspace back to sleep after some minutes, and nothing wakes it then.
        val acceptedAt = last?.takeIf { it.isWaiting }?.acceptedAt
        val changedAt = instant(workspace.updatedAt)
        val fellBack =
            workspace.state.known == WorkspaceState.Stopped &&
                acceptedAt != null && changedAt != null && changedAt > acceptedAt
        return if (fellBack) Trouble.DidNotStart(true, null, sending(Action.Start)) else null
    }

    private fun workLost(): Trouble? =
        facts.lostWork?.let {
            val key = "lost:${it.stoppedAt}"
            Trouble.WorkLost(it.restored, instant(it.stoppedAt), key, listOf(Action.Dismiss)).unlessDismissed()
        }

    /** The server names the cause only when the turn is over, which can take until the machine runs again. */
    private fun fellAsleep(): Trouble? {
        val isUnsettled = facts.live == null || facts.live == LiveState.Stopping
        val newer = newerEnd
        if (workspace?.state?.known != WorkspaceState.Stopped || !isUnsettled || newer?.isWaiting == true) return null
        val turn = turn.takeUnless { newer?.isRunning == true }
        val end = (if (turn == null) newer else turnEnd)?.takeIf { it.isRunning && it.messageId !in facts.stoppedHere }
        return if (end == null || turn?.hasEnded == true) null else Trouble.FellAsleep(end.messageId, goOn(turn))
    }

    private fun ofChat(): Trouble? {
        val turn = turn
        val newer = newerEnd
        return when (facts.live) {
            // Another turn runs when this one has ended. A message that waits behind this one changes nothing.
            LiveState.Working, LiveState.Waiting, LiveState.Stopping -> {
                turn?.takeUnless { it.hasEnded }?.let(::toolSignIn)
            }

            LiveState.Queued -> {
                null
            }

            LiveState.Idle, LiveState.Failed, null -> {
                if (newer != null) ending(null, newer) else turn?.let { ending(it, turnEnd) ?: toolSignIn(it) }
            }
        }
    }

    private fun ending(
        turn: TurnRecord?,
        end: TurnEnd?,
    ): Trouble? {
        val id = end?.messageId ?: turn?.id ?: return null
        val ended = turn?.takeIf { it.hasEnded }
        val hasFailed =
            when (end?.state?.known) {
                TurnEnd.State.Cancelled -> return cancelled(turn, end)

                TurnEnd.State.Completed -> false

                TurnEnd.State.Failed -> true

                // The agent may have been done, and only that word got lost.
                TurnEnd.State.Interrupted -> ended?.hasFailed ?: true

                // A turn that ended never goes on, so the list is older than the transcript.
                else -> ended?.hasFailed ?: (facts.live != null && turn?.failure != null)
            }
        if (turn?.isStopped == true) return null
        val isUndelivered = end?.state?.known == TurnEnd.State.Failed && !end.begun && turn?.status == null
        val reason = turn?.stopReason?.known?.takeIf { it in UNFINISHED }
        val failure = turn?.failure?.takeIf { hasFailed || it.isOfBackground }
        return when {
            turn?.contextFull == true -> {
                tooLong(turn, turn.endedAt)
            }

            turn != null && end?.modelOverloaded == true && hasFailed -> {
                Trouble.ModelUnavailable(turn.id, turn.model, sending(Action.ChooseModel))
            }

            turn != null && reason != null -> {
                unfinished(turn, reason)
            }

            turn != null && failure != null -> {
                failed(turn, failure)
            }

            turn?.roomFailed == true -> {
                tooLong(turn, turn.endedAt)
            }

            isUndelivered -> {
                notDelivered(id)
            }

            // The transcript that is about to come may say more.
            !hasFailed || facts.transcript == null -> {
                null
            }

            else -> {
                stoppedWorking(id)
            }
        }
    }

    private fun cancelled(
        turn: TurnRecord?,
        end: TurnEnd,
    ): Trouble? =
        when {
            end.isStop -> {
                null
            }

            end.startFailed -> {
                Trouble.DidNotStart(true, end.messageId, tryingAgain(end.messageId))
            }

            end.cancelCause?.known == TurnEnd.CancelCause.Sleep -> {
                Trouble.FellAsleep(end.messageId, goOn(turn))
            }

            end.cancelCause?.known == TurnEnd.CancelCause.SilentMachine -> {
                Trouble.StoppedAnswering(end.messageId, goOn(turn))
            }

            else -> {
                stoppedWorking(end.messageId)
            }
        }

    /** The server counts such a turn as completed. */
    private fun unfinished(
        turn: TurnRecord,
        reason: StopReason,
    ): Trouble? =
        when (reason) {
            StopReason.BlockingLimit -> {
                val until = turn.notices.mapNotNull { it.retryAt }.lastOrNull()
                Trouble.UsageLimit(turn.id, until, sending(Action.Continue))
            }

            StopReason.PromptTooLong -> {
                tooLong(turn, turn.endedAt)
            }

            else -> {
                Trouble.CutOff(turn.id, sending(Action.Continue))
            }
        }

    private fun failed(
        turn: TurnRecord,
        notice: TurnNotice,
    ): Trouble? {
        // The answer to the message is there. Only what ran behind it is missing.
        val again = if (notice.isOfBackground) sending(Action.Continue) else tryingAgain(turn.id)
        val cause = notice.cause as? TurnNotice.Cause.Provider
        if (notice.code == CONTEXT_FULL) return tooLong(turn, turn.endedAt ?: notice.at)
        if (cause == null) {
            return when (notice.code) {
                // Someone has to change a budget or a policy first.
                in POLICIES -> Trouble.StoppedWorking(turn.id, notice.words, emptyList())

                else -> Trouble.StoppedWorking(turn.id, notice.words, again)
            }
        }
        val agent = cause.agent ?: turn.agent
        return when (cause.reason.known) {
            TurnNotice.Reason.AuthRequired, TurnNotice.Reason.VerificationRequired -> {
                val needsVerification = cause.reason.known == TurnNotice.Reason.VerificationRequired
                val hasLogin = agent?.known in facts.availableAgents
                Trouble.SignedOut(turn.id, agent, login(cause), needsVerification, again.takeIf { hasLogin }.orEmpty())
            }

            TurnNotice.Reason.CreatorRequired -> {
                Trouble.CreatorMissing(turn.id, again)
            }

            TurnNotice.Reason.RateLimited -> {
                Trouble.UsageLimit(turn.id, notice.retryAt, again)
            }

            TurnNotice.Reason.ModelUnavailable -> {
                Trouble.ModelUnavailable(turn.id, turn.model, sending(Action.ChooseModel))
            }

            TurnNotice.Reason.SessionExpired -> {
                Trouble.ChatLost(turn.id, sending(Action.NewChat))
            }

            // The server's sentence promises that it goes on by itself, which it doesn't.
            TurnNotice.Reason.CredentialsUnavailable -> {
                Trouble.StoppedWorking(turn.id, null, again)
            }

            TurnNotice.Reason.ProviderUnavailable, null -> {
                Trouble.StoppedWorking(turn.id, notice.words, again)
            }
        }
    }

    private fun login(cause: TurnNotice.Cause.Provider): Trouble.Login? {
        val creatorId = workspace?.creatorUserId
        return when {
            creatorId == facts.viewerId -> Trouble.Login.Own
            creatorId != null -> Trouble.Login.Creators
            cause.loginRequiredFrom?.known == TurnNotice.LoginRequiredFrom.Creator -> Trouble.Login.Creators
            else -> null
        }
    }

    private fun tooLong(
        turn: TurnRecord,
        endedAt: Instant?,
    ): Trouble? {
        val room = turn.compactions.lastOrNull()?.takeIf { endedAt != null && it.startedAt > endedAt }
        // A machine that went down never says how it ended.
        if (room?.state == Compaction.State.Running && workspace?.isAtRest != true) return null
        if (room?.state == Compaction.State.Done) return stoppedWorking(turn.id)
        // Only where several people can write does the server say who may.
        val isAlone = workspace != null && workspace.canExecute == null
        val supported = turn.agent?.known.let { it == AgentId.Claude || it == AgentId.Codex }
        val canCompact = isAlone && (facts.canCompact ?: supported)
        val failed = turn.roomFailed
        val action = if (canCompact) Action.Compact else Action.NewChat
        return Trouble.TooLong(turn.id, canCompact, sending(action), failed)
    }

    /** The next message can use the tool, so this also shows after a turn that ended well. */
    private fun toolSignIn(turn: TurnRecord): Trouble? {
        // Someone who only reads can't connect it for the others.
        if (!canSend) return null
        val isRunning = facts.live == LiveState.Working || facts.live == LiveState.Waiting
        val asks =
            turn.notices.mapNotNull { notice ->
                val cause = (notice.cause as? TurnNotice.Cause.Tool)?.takeIf { it.needsSignIn }
                val isWaiting = notice.code == "mcp-sign-in-wait"
                val isCurrent = if (isWaiting) isRunning && !notice.isPast else notice.code == "mcp-tool-call"
                if (cause == null || !isCurrent) return@mapNotNull null
                val key = if (isWaiting) "tool:${cause.serverId}:wait" else "tool:${cause.serverId}"
                Trouble.ToolSignIn(cause.serverId, notice.tool, isWaiting, key, listOf(Action.SignIn, Action.Dismiss))
            }
        // While the agent waits for a tool, an earlier failure of it is old news.
        val waiting = asks.filter { it.isWaiting }.map { it.serverId }
        val open = asks.filter { it.key !in facts.dismissed && (it.isWaiting || it.serverId !in waiting) }
        return open.firstOrNull { it.isWaiting } ?: open.firstOrNull()
    }

    private fun stoppedWorking(id: String) = Trouble.StoppedWorking(id, null, tryingAgain(id))

    private fun notDelivered(id: String) = Trouble.NotDelivered(id, tryingAgain(id))

    /** An agent that never began has nothing to go on with. */
    private fun goOn(turn: TurnRecord?) = sending(if (turn == null) Action.TryAgain else Action.Continue)

    private fun tryingAgain(id: String) =
        sending(Action.TryAgain.takeUnless { turn?.id == id && turn?.isFromOtherChat == true })

    /** The server refuses it from someone who only reads. */
    private fun sending(action: Action?): List<Action> = listOfNotNull(action.takeIf { canSend })

    private fun <T : Trouble.Dismissible> T.unlessDismissed(): T? = takeIf { key !in facts.dismissed }

    private val TurnRecord.hasFailed: Boolean get() = status?.known == TurnStatus.Failed

    /** Why it failed, unless it got over that. */
    private val TurnRecord.failure: TurnNotice? get() = notices.lastOrNull { it.isFailure }?.takeUnless { it.isPast }

    private val TurnNotice.words: String?
        get() =
            message
                .replace(SPEAKER, "")
                .trim()
                .take(MAX_WORDS)
                .takeUnless { it.isEmpty() || it in NOTHING_MORE }

    /** Only the server's sentence has the name. */
    private val TurnNotice.tool: String?
        get() =
            message
                .takeIf { it.endsWith(SIGN_IN) }
                ?.removeSuffix(SIGN_IN)
                ?.trim()
                ?.ifEmpty { null }

    private companion object {
        val UNFINISHED =
            setOf(
                StopReason.BlockingLimit,
                StopReason.PromptTooLong,
                StopReason.MaxTokens,
                StopReason.BudgetExhausted,
            )

        /** The restore keeps its backup, so another start can work. As on the Mac. */
        val STARTABLE =
            setOf(
                "checkpoint_restore_failed",
                "checkpoint_download_failed",
                "checkpoint_prerequisites_missing",
                "checkpoint_repository_missing",
                "execution_first_boot_failed",
            )
        const val CONTEXT_FULL = "contextWindowExceeded"

        /** Codex names these, and their notices say what to do. */
        val POLICIES =
            setOf(
                "bioPolicy",
                "inferenceHookDenied",
                "apiKeySpendLimitExceeded",
                "projectSpendLimitExceeded",
                "organizationSpendLimitExceeded",
                "gatewaySpendLimitExceeded",
            )

        /** The end of the sentence that begins with the name of the tool. */
        const val SIGN_IN = " needs sign-in. Connect the server to continue."
        val SPEAKER = Regex("^\\s*(\u2237\\s*)?((Claude Code error|Claude|Codex|Cursor):\\s*)?")

        /** What the server writes when it knows nothing. */
        val NOTHING_MORE = setOf("The agent could not complete this request.", "The turn failed.")
        const val MAX_WORDS = 2_000
    }
}
