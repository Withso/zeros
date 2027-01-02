package build.zeros.core.create

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.Placement
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAccess
import build.zeros.core.WorkspaceRepository
import build.zeros.core.WorkspaceResponse
import build.zeros.core.WorkspaceState
import build.zeros.core.auth.AccountKey
import build.zeros.core.changes.WorkspaceComputer
import build.zeros.core.changes.checkout
import build.zeros.core.composer.AgentOptions
import build.zeros.core.known
import build.zeros.core.send.Posted
import build.zeros.core.send.QueuedMessage
import build.zeros.core.send.SendProblem
import build.zeros.core.send.SendQueue
import build.zeros.core.send.message
import build.zeros.core.send.options
import build.zeros.core.sharedCheckoutPath
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Clock

internal class CreateRunner(
    private val client: CloudClient,
    private val account: AccountKey,
    private val organizationId: String,
    private val online: StateFlow<Boolean>,
    private val stateClock: Clock,
    private val state: StateFlow<CreateState?>,
    private val computer: (Workspace) -> WorkspaceComputer,
    private val update: suspend (PendingCreate, suspend (CreateState, PendingCreate) -> CreationChange) -> Boolean,
) {
    private val posting = mutableMapOf<String, Deferred<WorkspaceResponse>>()

    /** A check after Stop can arrive while the original request is still in flight. */
    private suspend fun post(item: PendingCreate): WorkspaceResponse =
        coroutineScope {
            val request =
                synchronized(posting) {
                    posting.getOrPut(item.key) {
                        async(start = CoroutineStart.LAZY) { client.createWorkspace(item.body, item.key) }
                    }
                }
            try {
                request.await()
            } finally {
                synchronized(posting) {
                    if (request.isCompleted && posting[item.key] === request) posting.remove(item.key)
                }
            }
        }

    private suspend fun change(
        item: PendingCreate,
        edit: (PendingCreate) -> PendingCreate,
    ) = update(item) { before, latest -> CreationChange(before.with(edit(latest))) }

    suspend fun run(start: PendingCreate) {
        if (start.stopped) {
            checkStopped(start)
            return
        }
        var errors = if (start.stage == CreateStage.Unknown) PATIENCE else 0
        while (true) {
            val item =
                state.value
                    ?.pending
                    ?.get(start.id)
                    ?.takeIf { it.attempt == start.attempt && (it.active || it.stage == CreateStage.Unknown) }
                    ?: return
            if (!online.value) {
                change(item) { it.copy(stage = CreateStage.Waiting) }
                online.first { it }
                continue
            }
            try {
                if (item.workspaceId == null) {
                    val asked =
                        change(item) {
                            val stage = if (errors < PATIENCE) progress(it) else it.stage
                            it.copy(stage = stage, dispatched = true, mayHaveReceipt = true)
                        }
                    if (!asked) {
                        delay(POLL)
                        continue
                    }
                    val receipt = post(item)
                    val workspace = receipt.workspace
                    if (!workspace.belongsTo(item)) throw CloudFailure(CloudFailure.Reason.Unreadable)
                    // The same key always answers the original receipt, even after an archive or a later failure.
                    val recorded =
                        change(item) {
                            it.copy(
                                workspaceId = workspace.id,
                                uncertain = false,
                                stage = progress(it, workspace),
                                unreadableSubmoduleCount = receipt.unreadableSubmoduleCount?.takeIf { n -> n > 0 },
                            )
                        }
                    if (!recorded) {
                        val latest = state.value?.pending?.get(item.id)
                        if (latest != null && latest.stopped && latest.key == item.key &&
                            latest.attempt == item.attempt + 1
                        ) {
                            checkStopped(latest.copy(workspaceId = workspace.id))
                            return
                        }
                        delay(POLL)
                    }
                    errors = 0
                    continue
                }
                val workspace = client.workspace(organizationId, item.workspaceId)
                if (!workspace.belongsTo(item)) throw CloudFailure(CloudFailure.Reason.Unreadable)
                when {
                    workspace.archivedAt != null -> {
                        failed(item, CreateProblem.Archived)
                    }

                    workspace.state.known in listOf(WorkspaceState.Deleted, WorkspaceState.Deleting) -> {
                        failed(item, CreateProblem.Deleted)
                    }

                    workspace.confirmedStop -> {
                        change(item) {
                            it.copy(stage = CreateStage.Stopped, terminal = true, stopped = true)
                        }
                    }

                    workspace.state.known == WorkspaceState.Failed &&
                        (!item.retryStart || workspace.recoverable != true) -> {
                        failed(item, createProblem(workspace.errorCode), terminal = workspace.recoverable != true)
                    }

                    (workspace.access(account.accountId) as? WorkspaceAccess.Available)?.canExecute != true -> {
                        failed(item, CreateProblem.NoAccess)
                    }

                    workspace.state.known == WorkspaceState.Running -> {
                        when (workspace.hasCheckouts(item)) {
                            true -> prepare(item, workspace)
                            false -> throw CloudFailure(CloudFailure.Reason.Unreadable)
                            null -> change(item) { it.copy(stage = progress(it, workspace), retryStart = false) }
                        }
                    }

                    item.retryStart && (
                        workspace.state.known == WorkspaceState.Stopped ||
                            (workspace.state.known == WorkspaceState.Failed && workspace.recoverable == true)
                    ) -> {
                        client.start(workspace)
                        change(item) { it.copy(retryStart = false, stage = progress(it)) }
                    }

                    workspace.state.known in listOf(WorkspaceState.Stopped, WorkspaceState.Stopping) -> {
                        change(item) { it.copy(stage = CreateStage.Stopped, stopped = true) }
                    }

                    workspace.state.known == null -> {
                        throw CloudFailure(CloudFailure.Reason.Unreadable)
                    }

                    else -> {
                        change(item) { it.copy(stage = progress(it, workspace), retryStart = false) }
                    }
                }
                errors = 0
                delay(POLL)
            } catch (failure: CloudFailure) {
                when {
                    item.workspaceId == null && failure.status == 409 &&
                        failure.code == "cloud_computer_preparing" -> {
                        change(item) {
                            it.copy(stage = CreateStage.Preparing, mayHaveReceipt = item.mayHaveReceipt)
                        }
                        delay(60_000)
                        continue
                    }

                    // A first request is checked before anything is made. After one without an answer, a refusal
                    // doesn't tell whether that one was carried out.
                    item.workspaceId == null && !item.mayHaveReceipt &&
                        failure.reason == CloudFailure.Reason.Refused && failure.code != "idempotency_conflict" -> {
                        // The project or the organization's cloud workspaces are gone, and the lists say which.
                        val isGone = failure.code == "not_found"
                        val problem = if (isGone) CreateProblem.ChooseProject else createProblem(failure.code)
                        failed(item, problem, failure = failure)
                        return
                    }

                    failure.reason == CloudFailure.Reason.Refused &&
                        (item.workspaceId == null || failure.status == 404) -> {
                        // Access is checked again after commit, and a detail can be hidden temporarily.
                        val problem = createProblem(failure.code).takeIf { it in ACCESS_PROBLEMS }
                        change(item) {
                            it.copy(
                                stage = CreateStage.Unknown,
                                uncertain = true,
                                problem = problem,
                                repository = failure.repository,
                            )
                        }
                        return
                    }

                    failure.reason == CloudFailure.Reason.Refused -> {
                        failed(item, createProblem(failure.code), failure = failure)
                    }

                    else -> {
                        errors++
                        val unsure = errors >= PATIENCE
                        change(item) {
                            it.copy(
                                stage = if (unsure) CreateStage.Unknown else CreateStage.Checking,
                                uncertain = true,
                            )
                        }
                        // Silence can end at any time. What this version can't use stays like that.
                        if (unsure && failure.reason != CloudFailure.Reason.Unreachable) return
                    }
                }
                delay(if (errors < PATIENCE) POLL else POLL * 3)
            }
        }
    }

    private val Workspace.confirmedStop: Boolean get() =
        state.known == WorkspaceState.Failed && errorCode == "cloud_create_stopped"

    /** Reconciliation is isolated from delivery, including after process death. */
    private suspend fun checkStopped(item: PendingCreate) {
        try {
            online.first { it }
            val id =
                item.workspaceId ?: post(item).workspace.let {
                    if (!it.belongsTo(item)) throw CloudFailure(CloudFailure.Reason.Unreadable)
                    it.id
                }
            if (!change(item) { it.copy(workspaceId = id, stage = CreateStage.Checking) }) return
            val workspace = client.workspace(organizationId, id)
            if (!workspace.belongsTo(item)) throw CloudFailure(CloudFailure.Reason.Unreadable)
            val result =
                if (item.stopRequested && workspace.archivedAt == null &&
                    workspace.state.known == WorkspaceState.Creating && workspace.hasCheckouts(item) == true &&
                    state.value
                        ?.pending
                        ?.get(item.id)
                        ?.attempt == item.attempt
                ) {
                    val reply = client.stopCreation(id)
                    if (reply.confirmedStop) reply else client.workspace(organizationId, id)
                } else {
                    workspace
                }
            if (!result.belongsTo(item) || !result.id.equals(id, true)) {
                throw CloudFailure(CloudFailure.Reason.Unreadable)
            }
            val problem =
                when {
                    result.archivedAt != null -> CreateProblem.Archived

                    result.state.known in
                        listOf(
                            WorkspaceState.Deleted,
                            WorkspaceState.Deleting,
                        )
                    -> CreateProblem.Deleted

                    else -> null
                }
            val creating = result.state.known == WorkspaceState.Creating
            val outstanding = item.stopRequested && problem == null && creating
            change(item) {
                it.copy(
                    stage = if (outstanding) CreateStage.Unknown else CreateStage.Stopped,
                    stopRequested = outstanding,
                    terminal = result.confirmedStop,
                    problem = problem,
                )
            }
        } catch (_: CloudFailure) {
            change(item) { it.copy(stage = CreateStage.Unknown) }
        }
    }

    private fun Workspace.belongsTo(item: PendingCreate): Boolean {
        val selected = item.selection.project ?: return false
        if (organizationId != this@CreateRunner.organizationId || placement.known != Placement.Cloud ||
            creatorUserId != account.accountId || id.isBlank() ||
            (item.workspaceId != null && !id.equals(item.workspaceId, true))
        ) {
            return false
        }
        val ids = listOfNotNull(projectId, project?.id)
        // A project keeps the name its repository had when it joined, so the name counts only without a project.
        if (ids.isEmpty()) return repository.equals(selected.repositories.firstOrNull()?.repository, true)
        return ids.all { it.equals(selected.id, true) }
    }

    /**
     * Only the detail includes the project's checkouts. A legacy single checkout may have no project. Null while GitHub's
     * number of a renamed repository isn't reported yet.
     */
    private fun Workspace.hasCheckouts(item: PendingCreate): Boolean? {
        val expected = checkNotNull(item.selection.project).repositories
        if (expected.size > 1 && project == null && projectId == null) return false
        val actual = repositories ?: return expected.size == 1
        if (actual.size != expected.size) return false
        if (expected.size == 1) return true
        val same = expected.zip(actual) { chosen, checkout -> checkout.isOf(chosen) }
        return when {
            false in same -> false
            null in same -> null
            else -> true
        }
    }

    private fun WorkspaceRepository.isOf(chosen: CreateRepository): Boolean? {
        val number = github?.repositoryId
        return when {
            number != null && chosen.repositoryId != null -> number == chosen.repositoryId
            repository.equals(chosen.repository, true) -> true
            else -> if (chosen.repositoryId == null) false else null
        }
    }

    private fun progress(
        item: PendingCreate,
        workspace: Workspace? = null,
    ): CreateStage =
        when {
            workspace?.preparing == "computer" -> CreateStage.Preparing
            item.uncertain && workspace == null -> CreateStage.Checking
            stateClock.millis() - item.startedAt >= 90_000 -> CreateStage.Longer
            else -> CreateStage.Creating
        }

    private suspend fun failed(
        item: PendingCreate,
        problem: CreateProblem,
        terminal: Boolean = false,
        failure: CloudFailure? = null,
    ) = update(item) { before, latest ->
        val original =
            when {
                latest.visible -> null
                latest.messages.isEmpty() -> latest.field
                latest.field.isEmpty -> latest.messages.singleOrNull()?.field
                else -> null
            }
        val starts = latest.selection.starts
        val single = starts.entries.singleOrNull()?.takeIf { problem == CreateProblem.BranchGone }
        val repository = failure?.repository ?: single?.key
        val branch = failure?.branch ?: single?.takeIf { it.key == repository }?.value?.branch
        // Any intervening edit, including a second Send, owns its field independently.
        if ((latest.workspaceId == null || terminal) && original != null &&
            before.draft == latest.selection
        ) {
            CreationChange(
                before.copy(
                    pending = before.pending - latest.id,
                    problem = problem,
                    draft = latest.selection.copy(field = original, revision = before.draft.revision + 1),
                    repository = repository,
                    branch = branch,
                    refusedKey = latest.key.takeUnless { terminal },
                    refusedBody = latest.body.takeUnless { terminal },
                ),
            )
        } else {
            CreationChange(
                before.with(
                    latest.copy(
                        stage = CreateStage.Failed,
                        problem = problem,
                        terminal = terminal,
                        repository = repository,
                        branch = branch,
                    ),
                ),
            )
        }
    }

    private suspend fun prepare(
        item: PendingCreate,
        workspace: Workspace,
    ) {
        val target = item.selection.mergeInto
        if (target != null && workspace.checkout.baseBranch != target && !item.targetSet) {
            val fields =
                buildJsonObject {
                    put("newTarget", target)
                    put("rebase", false)
                }
            val reply = computer(workspace).ask("git.changeTarget", fields) as? JsonObject
            if (reply?.get("baseBranch") != JsonPrimitive(target)) throw CloudFailure(CloudFailure.Reason.Unreadable)
            if (!change(item) { it.copy(targetSet = true) }) return
        }
        if (item.messages.isEmpty()) {
            deliver(item, workspace, null)
            return
        }
        val options = client.agentOptions(workspace.id)
        if (!options.workspaceId.equals(workspace.id, true)) throw CloudFailure(CloudFailure.Reason.Unreadable)
        deliver(item, workspace, options)
    }

    private suspend fun deliver(
        item: PendingCreate,
        workspace: Workspace,
        options: AgentOptions?,
    ) = update(item) { before, latest ->
        if (options == null && latest.messages.isNotEmpty()) return@update CreationChange(before)
        val target = latest.selection.mergeInto?.takeIf { latest.targetSet }
        val updated = if (target == null) workspace else workspace.withTarget(target)
        val made = MadeWorkspace(updated, newId(), latest.unreadableSubmoduleCount, latest.field.choice)
        val messages =
            latest.messages.map { message ->
                QueuedMessage(
                    message.id,
                    message.field.message(workspace.sharedCheckoutPath),
                    checkNotNull(message.field.choice?.options),
                    message.createdAt,
                    lastStop = workspace.personStoppedAt ?: "none",
                    refreshWake = true,
                )
            }
        var queue = SendQueue(messages)
        for ((index, message) in messages.withIndex()) {
            val choice = checkNotNull(latest.messages[index].field.choice)
            val model = checkNotNull(options).model(choice)
            if (options.agent(choice)?.available != true || model == null ||
                (choice.effort != null && choice.effort !in model.effortLevels)
            ) {
                queue = queue.notSent(message, Posted.Refused(SendProblem.AgentNotSetUp, message.options.agent))
            } else if (choice.speed != null && model.supportsFast == false) {
                queue = queue.notSent(message, Posted.Refused(SendProblem.FastUnavailable))
            }
        }
        val recent =
            before.made.entries
                .toList()
                .takeLast(15)
                .associate { it.key to it.value }
        CreationChange(
            before.copy(pending = before.pending - item.id, made = recent + (item.id to made)),
            CreateTransfer(made, queue),
        )
    }

    private companion object {
        const val POLL = 5000L
        const val PATIENCE = 3
        val ACCESS_PROBLEMS =
            setOf(
                CreateProblem.Hold,
                CreateProblem.Pro,
                CreateProblem.NoAccess,
                CreateProblem.Sso,
                CreateProblem.GitHub,
                CreateProblem.GitHubExpired,
            )
    }
}

/** The worker confirms the target before its next Git report reaches the workspace list. */
private fun Workspace.withTarget(target: String): Workspace =
    copy(
        baseBranch = target,
        github = github?.copy(baseBranch = target),
        repositories =
            repositories?.map { entry ->
                if (entry.repository.equals(repository, true)) {
                    entry.copy(baseBranch = target, github = entry.github?.copy(baseBranch = target))
                } else {
                    entry
                }
            },
    )
