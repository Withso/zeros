package build.zeros.core.rooms

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.Workspace
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** What the details of a workspace can do to it. None of it needs the workspace awake. */
public enum class DetailsChange {
    /** Stops the computer, and with it an agent at work. */
    Archive,

    /** Also wakes it. */
    Unarchive,
    Start,
}

public data class DetailsProgress(
    val running: DetailsChange? = null,
    /** The last one, if it went wrong. */
    val failed: DetailsChange? = null,
    val problem: DetailsProblem? = null,
)

/** Why a change didn't happen. */
public enum class DetailsProblem {
    /** No answer, so nobody knows whether the server did it. */
    Unreachable,
    NotAllowed,

    /** While the workspace is made or deleted. */
    TooEarly,
    Other,
    ;

    internal companion object {
        fun of(failure: CloudFailure): DetailsProblem =
            when {
                failure.reason == CloudFailure.Reason.Unreachable -> Unreachable
                failure.code == "workspace_read_only" || failure.status == FORBIDDEN -> NotAllowed
                failure.code == "workspace_unavailable" -> TooEarly
                else -> Other
            }

        private const val FORBIDDEN = 403
    }
}

/** Changes one workspace, one thing at a time. It runs on the one thread of [scope]. */
public class DetailsChanges(
    private val client: CloudClient,
    private val scope: CoroutineScope,
    /** Hears how the workspace is now. The live connection tells it a moment later as well. */
    private val onAnswer: (Workspace) -> Unit = {},
) {
    private val mutableState = MutableStateFlow(DetailsProgress())
    public val state: StateFlow<DetailsProgress> = mutableState.asStateFlow()

    private val mutableMissed = MutableStateFlow<DetailsChange?>(null)

    /** What a menu asked for and didn't happen, until a screen takes it with [forgetMissed] and opens the details. */
    public val missed: StateFlow<DetailsChange?> = mutableMissed.asStateFlow()

    /** True once the server did it. It goes on when nobody waits for it any more. */
    public suspend fun make(
        change: DetailsChange,
        workspace: Workspace,
    ): Boolean =
        scope
            .async {
                if (state.value.running != null) return@async false
                mutableState.value = DetailsProgress(running = change)
                var end = DetailsProgress()
                try {
                    // The server takes the mark of the archive away when it starts one.
                    val isArchive = change == DetailsChange.Archive
                    onAnswer(if (isArchive) client.archive(workspace.id) else client.start(workspace))
                    true
                } catch (failure: CloudFailure) {
                    end = DetailsProgress(failed = change, problem = DetailsProblem.of(failure))
                    false
                } finally {
                    mutableState.value = end
                }
            }.await()

    /** The same for a menu, which is gone when the answer comes. The phone can also have been turned by then. */
    public fun ask(
        change: DetailsChange,
        workspace: Workspace,
    ) {
        scope.launch { if (!make(change, workspace)) mutableMissed.value = change }
    }

    public fun forgetMissed() {
        mutableMissed.value = null
    }

    /** The person saw what went wrong. */
    public fun forget() {
        if (state.value.running == null) mutableState.value = DetailsProgress()
    }
}
