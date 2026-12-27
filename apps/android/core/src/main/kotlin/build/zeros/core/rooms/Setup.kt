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
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Clock
import java.time.Instant
import java.util.UUID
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
    val retry: Retry? = null,
    val rights: SessionRights? = null,
) {
    public enum class Retry { Starting, Failed, Asleep }

    /** Giving an agent the job to repair it. */
    public enum class Repair {
        None,
        Sending,

        /** It didn't reach the session. */
        Failed,
        ChatGone,
        ChatClosed,

        /** The agent already has the job for this run. */
        Given,
    }

    /** It has something to say above the message field: that it runs, or that it didn't get to its end. */
    public val needsCard: Boolean
        get() = run != null && run.state != SetupRun.State.Succeeded && rights?.isArchived != true
}

@Serializable
internal data class PendingRepair(
    val run: String,
    val chat: String,
    val message: String,
)

internal class SetupRepairs(
    private val account: AccountKey,
    address: WorkspaceAddress,
    val primary: String,
    private val saved: SavedReads,
    scope: CoroutineScope,
    clock: Clock,
    val delivered: suspend (String, String) -> Boolean,
) {
    private val owner = SavedReadOwner.Workspace(address)
    private val saves = OrderedSaves(account, saved, scope, clock)
    private val others by lazy {
        scope.async {
            val value = saved.read(account, owner, OTHERS)?.value ?: return@async mutableMapOf<String, String>()
            try {
                WireJson.decodeFromString<MutableMap<String, String>>(value)
            } catch (_: IllegalArgumentException) {
                mutableMapOf()
            }
        }
    }

    private fun key(repository: String?) = (repository ?: primary).lowercase()

    suspend fun pending(repository: String?): PendingRepair? {
        val value = saved.read(account, owner, "setup.pending.${key(repository)}")?.value ?: return null
        return try {
            WireJson.decodeFromString<PendingRepair>(value)
        } catch (_: IllegalArgumentException) {
            null
        }
    }

    fun pending(
        repository: String?,
        value: PendingRepair?,
    ) = saves.save(owner, "setup.pending.${key(repository)}", value?.let { WireJson.encodeToString(it) })

    suspend fun last(repository: String?): String? =
        if (repository == null || repository.equals(primary, ignoreCase = true)) {
            saved.read(account, owner, GIVEN)?.value
        } else {
            others.await()[repository.lowercase()]
        }

    suspend fun remember(
        repository: String?,
        name: String,
    ) {
        if (repository == null || repository.equals(primary, ignoreCase = true)) {
            saves.save(owner, GIVEN, name)
        } else {
            val entries = others.await()
            entries[repository.lowercase()] = name
            saves.save(owner, OTHERS, WireJson.encodeToString(entries))
        }
    }

    companion object {
        // Older clients store a single timestamp for the first repository.
        const val GIVEN = "setup.given"
        const val OTHERS = "setup.given.repositories"
    }
}

public class Setup internal constructor(
    private val account: AccountKey,
    private val address: WorkspaceAddress,
    workspace: Flow<Workspace>,
    private val computer: WorkspaceComputer,
    private val repairs: SetupRepairs,
    private val scope: CoroutineScope,
    public val repository: String? = null,
    private val refresh: () -> Unit = {},
) {
    private val mutableState = MutableStateFlow(SetupState())
    public val state: StateFlow<SetupState> = mutableState.asStateFlow()

    /** The run that an agent was given to repair. */
    private var given: String? = null

    // The relay can acknowledge the start before the workspace document catches up.
    private var admitted: Instant? = null
    private var watching: Job? = null

    /** How the run ended, from the computer, which knows it a moment before the document. */
    private var ended: SetupRun.State? = null

    /** The computer said what runs, even if that has no name. */
    private var isNamed = false
    private val asked = MutableStateFlow(0)

    init {
        scope.launch {
            given = repairs.last(repository)
            repairs.pending(repository)?.let(::follow)
            workspace.collect(::heard)
        }
    }

    private fun heard(workspace: Workspace) {
        val rights = SessionRights.of(workspace, account.accountId)
        val reported = SetupRun.of(workspace, repository)
        val pending = admitted
        val isStale = pending != null && reported?.startedAt?.isBefore(pending) == true
        if (!isStale) admitted = null
        val run = if (isStale) state.value.run else reported
        val readable = rights.mayWrite && workspace.state.known == WorkspaceState.Running
        if (run?.name != state.value.run?.name) {
            ended = null
            isNamed = false
            val isGiven = run != null && run.name == given
            mutableState.value = SetupState(repair = if (isGiven) SetupState.Repair.Given else SetupState.Repair.None)
        }
        mutableState.update {
            it.copy(
                run = run?.settled,
                retry = it.retry.takeUnless { readable && it == SetupState.Retry.Asleep },
                isReadable = readable,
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
            state
                .map { next -> next.run?.name?.takeIf { next.isReadable && next.needsCard } }
                .distinctUntilChanged()
                .collectLatest { wanted ->
                    var wait = FIRST_WAIT
                    while (wanted != null && !isNamed) {
                        if (read(withOutput = false)?.reason != CloudFailure.Reason.Unreachable) break
                        delay(wait)
                        wait = minOf(wait * 2, LONGEST_WAIT)
                    }
                }
        }

    /** Reads what it prints until it ended, and then no more. The app calls it while the output is open. */
    public suspend fun followOutput(): Unit =
        here {
            val readable = state.map { next -> next.run?.name?.takeIf { next.isReadable } }.distinctUntilChanged()
            combine(readable, asked, ::Pair).collectLatest { (wanted, _) ->
                var wait = FIRST_WAIT
                while (wanted != null) {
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

    /** A retry must name exactly the run that the person saw, even after a lost reply. */
    public suspend fun rerun(
        previous: Instant,
        unsupported: suspend () -> Unit = {},
    ) {
        here {
            val before = state.value
            val run = before.run ?: return@here
            if (!before.hasFailure || run.startedAt != previous ||
                before.retry == SetupState.Retry.Starting || before.repair == SetupState.Repair.Sending
            ) {
                return@here
            }
            if (!before.isReadable) {
                mutableState.value = before.copy(retry = SetupState.Retry.Asleep)
                return@here
            }
            mutableState.value = before.copy(retry = SetupState.Retry.Starting)
            val params =
                buildJsonObject {
                    put("workspaceId", address.workspaceId)
                    put("repository", repository ?: repairs.primary)
                    put("expectedStartedAt", previous.toEpochMilli())
                }
            val result =
                try {
                    val answer = requestRun(params)
                    val start = WireJson.decodeFromJsonElement(Admission.serializer(), answer).startedAt
                    if (start <= previous.toEpochMilli()) throw CloudFailure(CloudFailure.Reason.Unreadable)
                    if (state.value.run?.startedAt != previous) return@here
                    val time = Instant.ofEpochMilli(start)
                    admitted = time
                    ended = null
                    isNamed = false
                    val running =
                        SetupRun(
                            SetupRun.State.Running,
                            time,
                            repository = repository,
                            repositoryName = run.repositoryName,
                        )
                    mutableState.update {
                        SetupState(
                            run = running,
                            isReadable = it.isReadable,
                            workspace = it.workspace,
                            rights = it.rights,
                        )
                    }
                    return@here
                } catch (failure: CloudFailure) {
                    if (state.value.run?.startedAt != previous) return@here
                    when (failure.code) {
                        UNSUPPORTED -> {
                            mutableState.update { it.copy(retry = null) }
                            unsupported()
                            return@here
                        }

                        "SETUP_BUSY" -> {
                            before.retry
                        }

                        "SETUP_CHANGED" -> {
                            refresh()
                            null
                        }

                        else -> {
                            SetupState.Retry.Failed
                        }
                    }
                } catch (_: IllegalArgumentException) {
                    SetupState.Retry.Failed
                }
            mutableState.update { if (it.run?.startedAt == previous) it.copy(retry = result) else it }
        }
    }

    private suspend fun requestRun(params: JsonObject): JsonElement {
        try {
            return computer.ask("workspace.rerunSetup", params)
        } catch (failure: CloudFailure) {
            if (failure.reason != CloudFailure.Reason.Unreachable) throw failure
            // The first request may already have launched a script. Never also ask an agent.
            try {
                return computer.ask("workspace.rerunSetup", params)
            } catch (again: CloudFailure) {
                if (again.code == UNSUPPORTED) throw failure
                throw again
            }
        }
    }

    @Serializable
    private class Admission(
        val startedAt: Long,
    )

    private fun follow(job: PendingRepair) {
        watching?.cancel()
        given = job.run
        watching =
            scope.launch {
                if (repairs.delivered(job.chat, job.message)) {
                    repairs.remember(repository, job.run)
                } else {
                    given = null
                    mark(job.run, SetupState.Repair.None)
                }
                repairs.pending(repository, null)
            }
    }

    public suspend fun repair(
        chat: String,
        room: () -> Room?,
        send: suspend (AgentJob) -> Boolean,
    ) {
        scope
            .async {
                val run = state.value.run ?: return@async
                if (!state.value.canRepair) return@async
                mark(run.name, SetupState.Repair.Sending)
                var end = SetupState.Repair.None
                try {
                    // The agent can read the output itself, so the job doesn't wait long for it.
                    if (state.value.isReadable) withTimeoutOrNull(PATIENCE) { read(withOutput = true) }
                    val current = state.value
                    if (current.run?.name != run.name || !current.hasFailure) return@async
                    val pending = PendingRepair(run.name, chat, UUID.randomUUID().toString())
                    val job = setupJob(run.state, current.command, current.output, repository)
                    if (room()?.isClosed == false && send(job.copy(messageId = pending.message))) {
                        repairs.pending(repository, pending)
                        follow(pending)
                        end = SetupState.Repair.Given
                    } else {
                        end =
                            when (room()?.isClosed) {
                                null -> SetupState.Repair.ChatGone
                                true -> SetupState.Repair.ChatClosed
                                false -> SetupState.Repair.Failed
                            }
                    }
                } catch (_: CloudFailure) {
                    end = SetupState.Repair.Failed
                } finally {
                    mark(run.name, end)
                }
            }.await()
    }

    private val SetupState.hasFailure: Boolean
        get() =
            rights?.mayWrite == true &&
                (run?.state == SetupRun.State.Failed || run?.state == SetupRun.State.Interrupted)

    private val SetupState.canRepair: Boolean
        get() =
            hasFailure && retry != SetupState.Retry.Starting && repair != SetupState.Repair.Sending &&
                repair != SetupState.Repair.Given

    private fun mark(
        name: String,
        repair: SetupState.Repair,
    ): Unit = mutableState.update { if (it.run?.name == name) it.copy(repair = repair) else it }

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
        if (withOutput) mutableState.update { if (it.run?.name == run) it.copy(failure = failure) else it }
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

    /** Each run has its own start time within the repository. */
    private val SetupRun.name: String get() = startedAt?.toEpochMilli().toString()

    internal companion object {
        private const val UNSUPPORTED = "CLOUD_V2_UNSUPPORTED"

        /** As on the Mac. */
        private val PACE: Duration = 900.milliseconds
        private val FIRST_WAIT: Duration = 5.seconds
        private val LONGEST_WAIT: Duration = 60.seconds
        private val PATIENCE: Duration = 5.seconds
    }
}
