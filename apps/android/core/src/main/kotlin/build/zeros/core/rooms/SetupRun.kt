package build.zeros.core.rooms

import build.zeros.core.Workspace
import build.zeros.core.WorkspaceState
import build.zeros.core.known
import java.time.Duration
import java.time.Instant

/** The setup script of a repository, which runs once in a new workspace. Its document tells this also while it sleeps. */
public data class SetupRun(
    val state: State,
    val startedAt: Instant?,
    val finishedAt: Instant? = null,
    val exitCode: Int? = null,
    /** Null where the exit code says it, or where a newer server gave another reason. */
    val reason: Reason? = null,
) {
    public enum class State {
        Running,
        Succeeded,
        Failed,

        /** The computer stopped under it. It never goes on by itself. */
        Interrupted,
    }

    public enum class Reason {
        /** After an hour. */
        TimedOut,

        /** Its file is missing, too large or not a text. */
        ScriptRefused,

        /** The folder of the repository was exchanged before it began. */
        SourceChanged,
    }

    /** Null while it runs. */
    public val took: Duration?
        get() {
            val from = startedAt ?: return null
            val to = finishedAt ?: return null
            return Duration.between(from, to).takeUnless { it.isNegative }
        }

    internal companion object {
        /** Null without a setup, and for a state that this version doesn't know. */
        fun of(workspace: Workspace): SetupRun? {
            val setup = workspace.setup
            val state =
                when (setup?.state) {
                    "running" -> if (workspace.canRunSetup) State.Running else State.Interrupted
                    "succeeded" -> State.Succeeded
                    "failed" -> State.Failed
                    "interrupted" -> State.Interrupted
                    else -> return null
                }
            return SetupRun(
                state = state,
                startedAt = setup.startedAt?.let(Instant::ofEpochMilli),
                finishedAt = setup.finishedAt?.let(Instant::ofEpochMilli),
                exitCode = setup.exitCode,
                reason =
                    when (setup.reason) {
                        "timed_out" -> Reason.TimedOut
                        "script_refused" -> Reason.ScriptRefused
                        "source_changed" -> Reason.SourceChanged
                        else -> null
                    },
            )
        }

        /**
         * A computer that stopped in the middle of its setup reports that only when it is awake again. Until then the
         * document still says that the setup runs.
         */
        private val Workspace.canRunSetup: Boolean
            get() =
                when (state.known) {
                    WorkspaceState.Creating, WorkspaceState.Running, null -> true

                    WorkspaceState.Stopping,
                    WorkspaceState.Stopped,
                    WorkspaceState.Starting,
                    WorkspaceState.Deleting,
                    WorkspaceState.Deleted,
                    WorkspaceState.Failed,
                    -> false
                }
    }
}
