package build.zeros.core.changes

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAccess
import build.zeros.core.WorkspaceState
import build.zeros.core.instantOf
import build.zeros.core.known
import build.zeros.core.link.LinkState
import build.zeros.core.rooms.DetailsFailure
import build.zeros.core.rooms.comesBack
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.time.Clock
import kotlin.time.Duration
import kotlin.time.Duration.Companion.hours
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** Whether what lies only on the computer of a workspace can be read. */
public enum class Wakefulness {
    /** It runs. Whoever asks it something waits for the link, if that isn't open. */
    Awake,
    Starting,
    Asleep,

    /** It didn't start, or it broke, and [WorkspaceSleep.start] can try again. */
    Failed,

    /** Nothing this person does brings it up: it isn't theirs to start, it is archived, or it is broken for good. */
    Closed,
}

/**
 * Wakes one workspace, only when the person asks for it or, for a while, uses its message field. The link then opens by
 * itself, as long as a screen keeps it. Everything here runs on one thread, the one of [scope].
 */
public class WorkspaceSleep(
    private val workspace: StateFlow<Workspace>,
    private val viewerId: String,
    private val link: StateFlow<LinkState>,
    private val client: CloudClient,
    private val scope: CoroutineScope,
    private val clock: Clock,
) {
    private var isStarting = false
    private var didFail = false

    /** It runs only since a moment ago, and its computer isn't ready for the link before that is open. */
    private var isComingUp = false

    /** The workspace as it was known when the link found it asleep. Whatever is newer than this is right. */
    private var foundAsleep: Workspace? = null

    private val mutableState = MutableStateFlow(wakefulness())
    public val state: StateFlow<Wakefulness> = mutableState.asStateFlow()

    private val mutableButton = MutableStateFlow<Wakefulness?>(null)

    /**
     * What stands above the message field: [Wakefulness.Asleep], [Wakefulness.Starting] or [Wakefulness.Failed], and
     * [Wakefulness.Closed] for a [failure] that no button helps. Null without the sleep rules, while it runs, and while
     * using the field still wakes it.
     */
    public val button: StateFlow<Wakefulness?> = mutableButton.asStateFlow()

    private val mutableFailure = MutableStateFlow<DetailsFailure?>(null)

    /** Why it didn't start the last time. Null while it starts or runs, and where the server doesn't say why. */
    public val failure: StateFlow<DetailsFailure?> = mutableFailure.asStateFlow()

    init {
        publish()
        scope.launch {
            combine(workspace, link) { workspace, _ -> workspace }.collectLatest { workspace ->
                if (link.value == LinkState.Open || workspace.state.known in COMING) didFail = false
                publish()
                while (state.value == Wakefulness.Asleep) {
                    val left = wakesOnUseFor(Duration.ZERO) ?: break
                    delay(minOf(left, LONGEST_WAIT))
                    publish()
                }
                if (isComingUp && workspace.isRunning) {
                    // From here on, what is asked says why there is no answer.
                    delay(PATIENCE)
                    isComingUp = false
                    update()
                }
            }
        }
    }

    /** The server runs the sleep rules, so the places that wait for the workspace speak of waking it. */
    public val hasRules: Boolean get() = workspace.value.sleepsByRules

    public fun start() {
        scope.launch { wake() }
    }

    /** The person tapped the message field or typed. A tap just before the button appeared still counts. */
    public fun use() {
        if (state.value == Wakefulness.Asleep && wakesOnUseFor(LATE_USE) != null) start()
    }

    /** A person inserted words or a file. Save the returned time with this draft even if the start is refused. */
    public fun draftInserted(lastWake: Long?): Long? {
        if (!hasRules) return null
        if (workspace.value.state.known != WorkspaceState.Stopped) {
            // Only the link may know that a workspace listed as running is asleep.
            use()
            return null
        }
        if (wakefulness() != Wakefulness.Asleep || DetailsFailure.ofStart(workspace.value) != null) return null
        val now = clock.millis()
        if (lastWake != null && now - lastWake in 0L until 1.hours.inWholeMilliseconds) return null
        start()
        return now
    }

    /** Null when using it no longer wakes it. */
    private fun wakesOnUseFor(grace: Duration): Duration? {
        val until = workspace.value.wakesOnUseUntil?.let(::instantOf) ?: return null
        return (until.toEpochMilli() - clock.millis()).milliseconds.plus(grace).takeIf { it > Duration.ZERO }
    }

    private suspend fun wake() {
        if (state.value != Wakefulness.Asleep && state.value != Wakefulness.Failed) return
        isStarting = true
        didFail = false
        publish()
        didFail =
            try {
                !comesUp(client.start(workspace.value))
            } catch (_: CloudFailure) {
                true
            }
        isStarting = false
        publish()
    }

    /** The server says that it starts, long before it runs. */
    private suspend fun comesUp(begun: Workspace): Boolean =
        withTimeoutOrNull(PATIENCE) {
            combine(workspace, link) { now, link ->
                // Until the news arrives, the workspace is still known as it was before.
                when {
                    link == LinkState.Open -> true
                    now.isRunning && now.updatedAt >= begun.updatedAt -> true
                    now.state.known in ENDS && now.updatedAt > begun.updatedAt -> false
                    else -> null
                }
            }.first { it != null }
        } == true

    private fun publish() {
        val workspace = workspace.value
        val link = link.value
        foundAsleep = if (link == LinkState.Asleep) foundAsleep ?: workspace else null
        isComingUp =
            when {
                link == LinkState.Open -> false

                !workspace.isRunning -> true

                // Nobody needs the link, or it won't come.
                link == LinkState.Closed || link == LinkState.Refused -> false

                // It says so of the time before.
                link == LinkState.Asleep -> foundAsleep !== workspace

                else -> isComingUp
            }
        update()
    }

    private fun update() {
        val state = wakefulness()
        val failure = if (state in STILL && mayStart) DetailsFailure.ofStart(workspace.value) else null
        mutableState.value = state
        mutableFailure.value = failure
        mutableButton.value =
            when (state) {
                Wakefulness.Awake -> {
                    null
                }

                Wakefulness.Closed -> {
                    state.takeIf { failure != null }
                }

                Wakefulness.Asleep -> {
                    val isStopping = workspace.value.state.known == WorkspaceState.Stopping
                    when {
                        failure != null -> Wakefulness.Failed
                        isStopping || wakesOnUseFor(Duration.ZERO) != null -> null
                        else -> state
                    }
                }

                Wakefulness.Starting, Wakefulness.Failed -> {
                    state
                }
            }.takeIf { workspace.value.sleepsByRules }
    }

    /** As far as it is up to this person. */
    private val mayStart: Boolean
        get() {
            val access = workspace.value.access(viewerId) as? WorkspaceAccess.Available
            return access?.canExecute == true && workspace.value.archivedAt == null
        }

    private fun wakefulness(): Wakefulness {
        val workspace = workspace.value
        if (!mayStart) return Wakefulness.Closed
        if (link.value == LinkState.Open) return Wakefulness.Awake
        if (isStarting) return Wakefulness.Starting
        val asleep = if (didFail) Wakefulness.Failed else Wakefulness.Asleep
        return when (workspace.state.known) {
            WorkspaceState.Creating, WorkspaceState.Starting -> {
                Wakefulness.Starting
            }

            WorkspaceState.Running -> {
                when {
                    foundAsleep === workspace -> asleep
                    isComingUp -> Wakefulness.Starting
                    else -> Wakefulness.Awake
                }
            }

            WorkspaceState.Stopping, WorkspaceState.Stopped -> {
                asleep
            }

            WorkspaceState.Failed -> {
                if (workspace.comesBack) Wakefulness.Failed else Wakefulness.Closed
            }

            WorkspaceState.Deleting, WorkspaceState.Deleted, null -> {
                Wakefulness.Closed
            }
        }
    }

    private val Workspace.isRunning: Boolean get() = state.known == WorkspaceState.Running

    private companion object {
        /** As long as the Mac waits for the connection to a workspace that starts. */
        val PATIENCE: Duration = 2.minutes

        /** Waiting stands still while the phone sleeps, so a long wait looks at the clock on the way. */
        val LONGEST_WAIT: Duration = 30.seconds
        val LATE_USE: Duration = 2.seconds
        val STILL = setOf(Wakefulness.Asleep, Wakefulness.Failed, Wakefulness.Closed)
        val COMING = setOf(WorkspaceState.Creating, WorkspaceState.Starting)
        val ENDS = setOf(WorkspaceState.Stopped, WorkspaceState.Failed, WorkspaceState.Deleted)
    }
}
