package build.zeros.session.chat

import android.content.res.Resources
import androidx.annotation.PluralsRes
import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.res.stringResource
import build.zeros.core.changes.ChangedFiles
import build.zeros.core.turns.Activity
import build.zeros.core.turns.Count
import build.zeros.core.turns.Group
import build.zeros.core.turns.Now
import build.zeros.core.turns.Step
import build.zeros.session.R

/** The words of one kind of step: with what it is about and without, when it is over and while it runs. */
private class StepWords(
    @param:StringRes val of: Int?,
    @param:StringRes val alone: Int,
    @param:StringRes val ofNow: Int?,
    @param:StringRes val aloneNow: Int,
)

private val Step.Kind.words: StepWords
    get() =
        when (this) {
            Step.Kind.Thought -> {
                StepWords(
                    R.string.chat_step_thought_of,
                    R.string.chat_step_thought,
                    R.string.chat_step_thought_of_now,
                    R.string.chat_step_thought_now,
                )
            }

            Step.Kind.Read -> {
                StepWords(
                    R.string.chat_step_read_of,
                    R.string.chat_step_read,
                    R.string.chat_step_read_of_now,
                    R.string.chat_step_read_now,
                )
            }

            Step.Kind.Picture -> {
                StepWords(null, R.string.chat_step_picture, null, R.string.chat_step_picture_now)
            }

            Step.Kind.Search -> {
                StepWords(
                    R.string.chat_step_search_of,
                    R.string.chat_step_search,
                    R.string.chat_step_search_of_now,
                    R.string.chat_step_search_now,
                )
            }

            Step.Kind.List -> {
                StepWords(
                    R.string.chat_step_list_of,
                    R.string.chat_step_list,
                    R.string.chat_step_list_of_now,
                    R.string.chat_step_list_now,
                )
            }

            Step.Kind.Edit -> {
                StepWords(
                    R.string.chat_step_edit_of,
                    R.string.chat_step_edit,
                    R.string.chat_step_edit_of_now,
                    R.string.chat_step_edit_now,
                )
            }

            Step.Kind.Write -> {
                StepWords(
                    R.string.chat_step_write_of,
                    R.string.chat_step_write,
                    R.string.chat_step_write_of_now,
                    R.string.chat_step_write_now,
                )
            }

            Step.Kind.Delete -> {
                StepWords(
                    R.string.chat_step_delete_of,
                    R.string.chat_step_delete,
                    R.string.chat_step_delete_of_now,
                    R.string.chat_step_delete_now,
                )
            }

            Step.Kind.Move -> {
                StepWords(
                    R.string.chat_step_move_of,
                    R.string.chat_step_move,
                    R.string.chat_step_move_of_now,
                    R.string.chat_step_move_now,
                )
            }

            Step.Kind.Command -> {
                StepWords(
                    R.string.chat_step_command_of,
                    R.string.chat_step_command,
                    R.string.chat_step_command_of_now,
                    R.string.chat_step_command_now,
                )
            }

            Step.Kind.WebSearch -> {
                StepWords(
                    R.string.chat_step_web_search_of,
                    R.string.chat_step_web_search,
                    R.string.chat_step_web_search_of_now,
                    R.string.chat_step_web_search_now,
                )
            }

            Step.Kind.WebPage -> {
                StepWords(
                    R.string.chat_step_web_page_of,
                    R.string.chat_step_web_page,
                    R.string.chat_step_web_page_of_now,
                    R.string.chat_step_web_page_now,
                )
            }

            Step.Kind.Tool, Step.Kind.Other -> {
                StepWords(
                    R.string.chat_step_tool_of,
                    R.string.chat_step_tool,
                    R.string.chat_step_tool_of_now,
                    R.string.chat_step_tool_now,
                )
            }

            Step.Kind.Skill -> {
                StepWords(
                    R.string.chat_step_skill_of,
                    R.string.chat_step_skill,
                    R.string.chat_step_skill_of_now,
                    R.string.chat_step_skill_now,
                )
            }

            Step.Kind.Tasks -> {
                StepWords(null, R.string.chat_step_tasks, null, R.string.chat_step_tasks_now)
            }

            Step.Kind.Question -> {
                StepWords(
                    R.string.chat_step_question_of,
                    R.string.chat_step_question,
                    R.string.chat_step_question_of_now,
                    R.string.chat_step_question_now,
                )
            }

            Step.Kind.Approval -> {
                StepWords(
                    R.string.chat_step_approval_of,
                    R.string.chat_step_approval,
                    R.string.chat_step_approval_of_now,
                    R.string.chat_step_approval_now,
                )
            }

            Step.Kind.MadeRoom -> {
                StepWords(null, R.string.chat_step_made_room, null, R.string.chat_step_made_room_now)
            }

            Step.Kind.PullRequest -> {
                StepWords(
                    null,
                    R.string.chat_step_pull_request,
                    null,
                    R.string.chat_step_pull_request_now,
                )
            }

            Step.Kind.Wait -> {
                StepWords(null, R.string.chat_step_wait, null, R.string.chat_step_wait_now)
            }

            Step.Kind.Said -> {
                StepWords(null, R.string.chat_step_said, null, R.string.chat_step_said_now)
            }
        }

/** What the row of a step says. */
internal fun Resources.words(step: Step): String {
    step.title?.let { return it }
    val isRunning = step.state == Step.State.Running
    val subject = step.subject
    val seconds = subject?.toIntOrNull()
    if (step.kind == Step.Kind.Wait && seconds != null) {
        return plural(if (isRunning) R.plurals.chat_step_waiting else R.plurals.chat_step_waited, seconds)
    }
    // A message in between and an unknown tool have no words but their own.
    if (subject != null && (step.kind == Step.Kind.Said || step.kind == Step.Kind.Other)) return subject
    val words = step.kind.words
    val of = if (isRunning) words.ofNow else words.of
    return if (subject != null && of != null) {
        getString(of, subject)
    } else {
        getString(if (isRunning) words.aloneNow else words.alone)
    }
}

/** The line of a group: "Edited 2 files, ran 1 command". */
internal fun Resources.words(
    group: Group,
    files: ChangedFiles? = null,
): String {
    val counts = if (files == null) group.counts else listOf(Count(Activity.Edited, files.files.size))
    var line = ""
    counts.forEachIndexed { index, count ->
        val part = words(count, isFirst = index == 0)
        line = if (index == 0) part else getString(R.string.chat_group_join, line, part)
    }
    line = line.replaceFirstChar(Char::uppercaseChar)
    if (group.failed == 0) return line
    return getQuantityString(R.plurals.chat_group_failed, group.failed, line, group.failed)
}

private fun Resources.words(
    count: Count,
    isFirst: Boolean,
): String {
    fun words(
        @PluralsRes done: Int,
        @PluralsRes now: Int,
    ) = plural(if (count.isRunning) now else done, count.times)
    return when (count.activity) {
        // "Explored 4 files", but "Ran 1 command, read 2 files".
        Activity.Explored -> {
            if (isFirst) {
                words(R.plurals.chat_group_explored, R.plurals.chat_group_explored_now)
            } else {
                words(R.plurals.chat_group_read, R.plurals.chat_group_read_now)
            }
        }

        Activity.SawPictures -> {
            words(R.plurals.chat_group_pictures, R.plurals.chat_group_pictures_now)
        }

        Activity.Edited -> {
            words(R.plurals.chat_group_edited, R.plurals.chat_group_edited_now)
        }

        Activity.Wrote -> {
            words(R.plurals.chat_group_wrote, R.plurals.chat_group_wrote_now)
        }

        Activity.Ran -> {
            words(R.plurals.chat_group_ran, R.plurals.chat_group_ran_now)
        }

        Activity.Searched -> {
            words(R.plurals.chat_group_searched, R.plurals.chat_group_searched_now)
        }

        Activity.Used -> {
            words(R.plurals.chat_group_used, R.plurals.chat_group_used_now)
        }

        Activity.Said -> {
            words(R.plurals.chat_group_said, R.plurals.chat_group_said_now)
        }

        Activity.Thought -> {
            getString(if (count.isRunning) R.string.chat_group_thought_now else R.string.chat_group_thought)
        }
    }
}

private fun Resources.plural(
    @PluralsRes id: Int,
    count: Int,
): String = getQuantityString(id, count, count)

/** What the last line says while the agent works. Null where only the mark stands. */
internal fun Resources.words(now: Now): String? =
    when (now) {
        is Now.Doing -> words(now.step)
        Now.Thinking -> getString(R.string.chat_step_thought_now)
        Now.Writing -> null
        Now.MakingRoom -> getString(R.string.chat_now_making_room)
        is Now.WaitingForHelpers -> plural(R.plurals.chat_now_helpers, now.count)
        Now.WaitingForTasks -> getString(R.string.chat_now_tasks)
        Now.Stopping -> getString(R.string.above_stopping)
        Now.Reconnecting -> getString(R.string.above_reconnecting)
    }
