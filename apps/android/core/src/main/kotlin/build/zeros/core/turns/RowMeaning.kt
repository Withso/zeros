package build.zeros.core.turns

import build.zeros.core.turns.Entry.Call.Status

// What a message means for the turn that it stands in.

internal const val COMPACTION = "compaction"

/** If the agent did it itself, or is at it. */
internal val Row.isWork: Boolean
    get() =
        when (entry) {
            is Entry.Words -> entry.isShown
            is Entry.Call -> !entry.isQuiet && entry.kind != BACKGROUND_TASK && entry.kind != HARNESS_SWITCH
            is Entry.Person, is Entry.Thought, is Entry.Unknown -> true
            is Entry.Switch, is Entry.Notice, is Entry.Silent -> false
        }

/** If it says nothing about whether the words before it were the last ones. */
internal val Row.mayFollowAnswer: Boolean
    get() =
        when (entry) {
            is Entry.Words -> {
                !entry.isShown || entry.isNote || entry.phase != "commentary"
            }

            is Entry.Call -> {
                entry.kind == BACKGROUND_TASK || entry.kind == HARNESS_SWITCH || entry.isCompactionByPerson ||
                    (entry.kind == COMPACTION && entry.status == Status.Completed) || entry.kind == "budget_stop" ||
                    presented != null || (!entry.isHelper && steps(isRunning = false).isEmpty())
            }

            is Entry.Thought -> {
                steps(isRunning = false).isEmpty()
            }

            is Entry.Notice -> {
                entry.code != null && calmNotices.any(entry.code::startsWith)
            }

            is Entry.Silent, is Entry.Unknown, is Entry.Switch -> {
                true
            }

            is Entry.Person -> {
                entry.isNote
            }
        }

internal val Row.isHelper: Boolean get() = entry is Entry.Call && entry.isHelper

internal val Row.isCompaction: Boolean get() = entry is Entry.Call && entry.kind == COMPACTION

internal val Row.isMakingRoom: Boolean
    get() = entry is Entry.Call && entry.kind == COMPACTION && entry.status == Status.Running

internal val Entry.Call.isCompactionByPerson: Boolean
    get() = kind == COMPACTION && input["trigger"].string == "manual"

internal val Entry.Words.isShown: Boolean get() = !isQuiet && !isRetracted && text.isNotBlank()

/** Some agents say it themselves. */
internal val Entry.Words.isDeclaredAnswer: Boolean get() = phase == "final_answer" || phase == "partial_answer"

/** The words of a program around the agent, and not the agent's own. */
internal val Entry.Words.isNote: Boolean
    get() =
        listOfNotNull(id, messageId).any {
            besideAnswer.any(it::startsWith) || verification.containsMatchIn(it)
        }

private val besideAnswer = listOf("claude-feedback-", "model-fallback-", "wakeup-")

private val verification = Regex("(^|-)unsupported-verification:")

/** They say something about the account or a task, not about the answer. */
private val calmNotices = listOf("claude-background-", "claude-rate-limit:", "model_safety_buffering")
