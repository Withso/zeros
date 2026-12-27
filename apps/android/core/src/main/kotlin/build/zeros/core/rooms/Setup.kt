package build.zeros.core.rooms

import build.zeros.core.CloudFailure
import build.zeros.core.OrderedSaves
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAddress
import build.zeros.core.WorkspaceState
import build.zeros.core.auth.AccountKey
import build.zeros.core.changes.WorkspaceComputer
import build.zeros.core.known
import build.zeros.core.pulls.AgentJob
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Clock
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

public data class SetupState(
    /** Null without a setup. */
    val run: SetupRun? = null,
    /** What runs, such as `pnpm install`. Null until the computer of the workspace said it. */
    val command: String? = null,
    /** Null until it was read. */
    val output: SetupOutput? = null,
    /** The computer can tell the command and the output now: it is awake, and the person may ask it. */
    val isReadable: Boolean = false,
    /** What the computer is at, which says why it can't tell anything. */
    val workspace: DetailsState? = null,
    /** Why the last read of the output brought nothing. */
    val failure: CloudFailure? = null,
    val repair: Repair = Repair.None,
    val rights: SessionRights? = null,
) {
    /** Giving an agent the job to repair it. */
    public enum class Repair {
        None,
        Sending,

        /** It didn't reach the session. */
        Failed,

        /** An agent has it, so there is nothing left to say about this run. */
        Given,
    }

    /** It has something to say above the message field: that it runs, or that it didn't get to its end. */
    public val needsCard: Boolean
        get() =
            when (run?.state) {
                null, SetupRun.State.Succeeded -> {
                    false
                }

                SetupRun.State.Running -> {
                    rights?.isArchived != true
                }

                SetupRun.State.Failed, SetupRun.State.Interrupted -> {
                    rights?.isArchived != true &&
                        repair != Repair.Given
                }
            }
}

/**
 * The setup of one workspace. Its document tells the state, and the computer the command and the output. Everything here
 * runs on the one thread of [scope].
 */
public class Setup(
    private val account: AccountKey,
    private val address: WorkspaceAddress,
    /** The document of the workspace, again whenever it changes. */
    workspace: Flow<Workspace>,
    private val computer: WorkspaceComputer,
    saved: SavedReads,
    private val scope: CoroutineScope,
    clock: Clock = Clock.systemUTC(),
) {
    private val mutableState = MutableStateFlow(SetupState())
    public val state: StateFlow<SetupState> = mutableState.asStateFlow()

    private val owner = SavedReadOwner.Workspace(address)
    private val saves = OrderedSaves(account, saved, scope, clock)

    /** The run that an agent was given to repair. */
    private var given: String? = null

    /** How the run ended, from the computer, which knows it a moment before the document. */
    private var ended: SetupRun.State? = null

    /** The computer said what runs, even if that has no name. */
    private var isNamed = false
    private val asked = MutableStateFlow(0)

    init {
        scope.launch {
            // First of all, so a card that is done with never shows up for a moment.
            given = saved.read(account, owner, GIVEN)?.value
            workspace.collect(::heard)
        }
    }

    private fun heard(workspace: Workspace) {
        val rights = SessionRights.of(workspace, account.accountId)
        val run = SetupRun.of(workspace)
        if (run?.name != state.value.run?.name) {
            ended = null
            isNamed = false
            val isGiven = run != null && run.name == given
            mutableState.value = SetupState(repair = if (isGiven) SetupState.Repair.Given else SetupState.Repair.None)
        }
        mutableState.update {
            it.copy(
                run = run?.settled,
                isReadable = rights.mayWrite && workspace.state.known == WorkspaceState.Running,
                workspace = DetailsState.of(workspace),
                rights = rights,
            )
        }
    }

    private val SetupRun.settled: SetupRun
        get() = ended?.takeIf { state == SetupRun.State.Running }?.let { copy(state = it) } ?: this

    /** Finds out what runs, until it is cancelled. The app calls it while the session is on screen. */
    public suspend fun stayCurrent(): Unit =
        here {
            state.map { it.isReadable && it.needsCard }.distinctUntilChanged().collectLatest { isWanted ->
                var wait = FIRST_WAIT
                while (isWanted && !isNamed) {
                    if (read(withOutput = false)?.reason != CloudFailure.Reason.Unreachable) break
                    delay(wait)
                    wait = minOf(wait * 2, LONGEST_WAIT)
                }
            }
        }

    /** Reads what it prints until it ended, and then no more. The app calls it while the output is open. */
    public suspend fun followOutput(): Unit =
        here {
            val readable = state.map { it.isReadable }.distinctUntilChanged()
            combine(readable, asked, ::Pair).collectLatest { (isReadable, _) ->
                var wait = FIRST_WAIT
                while (isReadable) {
                    val failure = read(withOutput = true)
                    when {
                        failure == null && state.value.run?.state != SetupRun.State.Running -> {
                            break
                        }

                        failure == null -> {
                            wait = FIRST_WAIT
                            delay(PACE)
                        }

                        failure.reason != CloudFailure.Reason.Unreachable -> {
                            break
                        }

                        else -> {
                            delay(wait)
                            wait = minOf(wait * 2, LONGEST_WAIT)
                        }
                    }
                }
            }
        }

    /** The person doesn't want to wait for the next try. */
    public fun readAgain(): Unit = asked.update { it + 1 }

    /**
     * Gives an agent the job to repair it, with the last lines it printed. [send] puts that into a session, and says
     * false when it can't. Once an agent has it, this run needs no card any more, on a later start of the app
     * neither.
     */
    public suspend fun repair(send: suspend (AgentJob) -> Boolean) {
        scope
            .async {
                val run = state.value.run ?: return@async
                if (state.value.repair == SetupState.Repair.Sending) return@async
                mark(run, SetupState.Repair.Sending)
                var end = SetupState.Repair.None
                try {
                    // The agent can read the output itself, so the job doesn't wait long for it.
                    if (state.value.isReadable) withTimeoutOrNull(PATIENCE) { read(withOutput = true) }
                    val isGiven = with(state.value) { send(setupJob(run.state, command, output)) }
                    if (isGiven) {
                        given = run.name
                        saves.save(owner, GIVEN, run.name)
                    }
                    end = if (isGiven) SetupState.Repair.Given else SetupState.Repair.Failed
                } catch (_: CloudFailure) {
                    end = SetupState.Repair.Failed
                } finally {
                    mark(run, end)
                }
            }.await()
    }

    private fun mark(
        run: SetupRun,
        repair: SetupState.Repair,
    ): Unit = mutableState.update { if (it.run?.name == run.name) it.copy(repair = repair) else it }

    /** Asks the computer. Null once it answered. */
    private suspend fun read(withOutput: Boolean): CloudFailure? {
        val run = state.value.run?.name
        val failure =
            try {
                val answer = answer(withOutput)
                if (state.value.run?.name != run) return null
                isNamed = true
                ended = answer.ended ?: ended
                mutableState.update {
                    it.copy(
                        run = it.run?.settled,
                        command = answer.command?.takeUnless(String::isBlank) ?: it.command,
                        output =
                            if (withOutput) {
                                SetupOutput.of(answer.log.orEmpty(), answer.truncated == true)
                            } else {
                                it.output
                            },
                    )
                }
                null
            } catch (failure: CloudFailure) {
                failure
            }
        if (withOutput) mutableState.update { it.copy(failure = failure) }
        return failure
    }

    private suspend fun answer(withOutput: Boolean): SetupAnswer {
        val fields =
            buildJsonObject {
                put("workspaceId", address.workspaceId)
                put("omitLog", !withOutput)
            }
        val answer = computer.ask("workspace.setupInfo", fields)
        return try {
            WireJson.decodeFromJsonElement(SetupAnswer.serializer(), answer)
        } catch (_: IllegalArgumentException) {
            throw CloudFailure(CloudFailure.Reason.Unreadable)
        }
    }

    private suspend fun here(work: suspend () -> Unit): Unit =
        withContext(scope.coroutineContext.minusKey(Job)) { work() }

    /** A workspace runs its setup once, and a new one starts at another time. */
    private val SetupRun.name: String get() = startedAt?.toEpochMilli().toString()

    internal companion object {
        const val GIVEN = "setup.given"

        /** As on the Mac. */
        private val PACE: Duration = 900.milliseconds
        private val FIRST_WAIT: Duration = 5.seconds
        private val LONGEST_WAIT: Duration = 60.seconds
        private val PATIENCE: Duration = 5.seconds
    }
}
