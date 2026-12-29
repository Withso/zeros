package build.zeros.android.cloud

import build.zeros.core.WorkspaceState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Duration
import java.time.Instant
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

/**
 * How the [cloud] answers about what a workspace does when it begins, and its archive. A setup does only what it is
 * told to: [begin], [print], and in the end [end]. The one of the workspace that runs ended long ago.
 */
internal class SampleSetup(
    private val cloud: SampleCloud,
) {
    /** How a setup is, as the document of its workspace says it, and as the computer says it. */
    enum class State(
        val inDocument: String,
        val onComputer: String,
    ) {
        Running("running", "running"),
        Succeeded("succeeded", "passed"),
        Failed("failed", "failed"),
        Interrupted("interrupted", "stopped"),
    }

    private class Run(
        val command: String,
        val startedAt: Instant,
    ) {
        val log = StringBuilder()
        var state = State.Running
    }

    var supportsRerun = false
    var attempts = 0
    val reran = mutableListOf<String>()
    private val previous = mutableMapOf<Pair<SampleWorkspace, String>, Long>()
    private val runs = mutableMapOf<Pair<SampleWorkspace, String>, Run>()

    /** What a computer says to whoever asks for its setup, as long as it is set. */
    var readRefusal: SampleRefusal? = null

    /** What the server says to whoever archives a workspace, starts it or brings it back, as long as it is set. */
    var refusal: SampleRefusal? = null

    /** How long a machine takes until it is stopped. */
    var stopTime = 2.seconds

    /** What starts as soon as its machine is stopped, with the request for it. */
    private val restarts = mutableMapOf<SampleWorkspace, SampleRequest>()

    init {
        with(cloud.running) {
            put(Run(INSTALL, createdAt))
            print(this, *INSTALLED)
            put(State.Succeeded, exitCode = 0, at = createdAt + Duration.ofSeconds(48))
        }
        cloud.operations["workspace.setupInfo"] = ::info
        cloud.operations["workspace.rerunSetup"] = ::rerun
        cloud.routes["POST /v1/cloud-v2/workspaces/{id}/archive"] = { archive(cloud.workspace(it)) }
        val start = cloud.routes.getValue(START)
        cloud.routes[START] = { request ->
            refusal?.let { throw it }
            // The mark of the archive goes away with every start.
            cloud.workspace(request).fields -= ARCHIVED
            start(request)
        }
        cloud.routes["POST /v1/cloud-v2/workspaces/{id}/restart"] = { request ->
            val workspace = cloud.workspace(request)
            if (workspace.state == WorkspaceState.Stopping) restarts[workspace] = request
            cloud.routes.getValue(START)(request)
        }
    }

    private fun rerun(
        workspace: SampleWorkspace,
        params: JsonObject,
    ): JsonObject {
        val name = params.text("repository") ?: throw SampleRefusal(400, "VALIDATION_FAILED")
        val expected = params.text("expectedStartedAt")?.toLongOrNull() ?: throw SampleRefusal(400, "VALIDATION_FAILED")
        val key = workspace to name
        val last = runs[key] ?: throw SampleRefusal(400, "SETUP_CHANGED")
        if (previous[key] == expected) return buildJsonObject { put("startedAt", last.startedAt.toEpochMilli()) }
        if (last.state == State.Running) throw SampleRefusal(409, "SETUP_BUSY")
        if (last.startedAt.toEpochMilli() != expected) throw SampleRefusal(409, "SETUP_CHANGED")
        previous[key] = expected
        val start = maxOf(expected + 1, System.currentTimeMillis())
        workspace.put(Run(last.command, Instant.ofEpochMilli(start)), name)
        reran += name
        cloud.change(workspace, what = "document")
        return buildJsonObject { put("startedAt", start) }
    }

    /** A first setup, or a setup started by another device. */
    fun begin(
        workspace: SampleWorkspace,
        command: String = INSTALL,
        repository: String = workspace.repository,
    ) {
        workspace.put(Run(command, Instant.now()), repository)
        cloud.change(workspace, what = "document")
    }

    fun print(
        workspace: SampleWorkspace,
        vararg lines: String,
        repository: String = workspace.repository,
    ) {
        lines.forEach {
            runs
                .getValue(workspace to repository)
                .log
                .append(it)
                .append("\r\n")
        }
    }

    /** The [reason] stands where no [exitCode] says it, such as `timed_out`. */
    fun end(
        workspace: SampleWorkspace,
        state: State,
        exitCode: Int? = null,
        reason: String? = null,
        repository: String = workspace.repository,
    ) {
        workspace.put(state, exitCode, Instant.now(), reason, repository)
        cloud.change(workspace, what = "document")
    }

    /** All of it at the pace of a real one. With [fails], it doesn't get to its end. */
    suspend fun play(
        workspace: SampleWorkspace,
        fails: Boolean,
    ) {
        begin(workspace)
        for (line in if (fails) NOT_INSTALLED else INSTALLED) {
            delay(700.milliseconds)
            print(workspace, line)
        }
        delay(1.seconds)
        if (fails) end(workspace, State.Failed, exitCode = 1) else end(workspace, State.Succeeded, exitCode = 0)
    }

    private fun SampleWorkspace.put(
        run: Run,
        name: String = repository,
    ) {
        runs[this to name] = run
        setups[name] =
            buildJsonObject {
                put("state", run.state.inDocument)
                put("startedAt", run.startedAt.toEpochMilli())
            }
    }

    private fun SampleWorkspace.put(
        state: State,
        exitCode: Int?,
        at: Instant,
        reason: String? = null,
        name: String = repository,
    ) {
        val run = runs.getValue(this to name)
        run.state = state
        setups[name] =
            buildJsonObject {
                put("state", state.inDocument)
                put("startedAt", run.startedAt.toEpochMilli())
                put("finishedAt", at.toEpochMilli())
                if (exitCode != null) put("exitCode", exitCode)
                if (reason != null) put("reason", reason)
            }
    }

    private fun info(
        workspace: SampleWorkspace,
        parameters: JsonObject,
    ): JsonObject {
        readRefusal?.let { throw it }
        val requested = parameters.text("repository") ?: workspace.repository
        val name =
            (workspace.repositories.keys + workspace.repository).find { it.equals(requested, ignoreCase = true) }
                ?: throw SampleRefusal(404, "WORKSPACE_NOT_FOUND")
        val run = runs[workspace to name]
        val log = if (parameters.text("omitLog") == "true") "" else "${run?.log ?: ""}"
        return buildJsonObject {
            put("hasCommand", run != null)
            put("command", run?.command)
            put("state", run?.state?.onComputer)
            put("log", log.take(LONGEST_LOG))
            put("truncated", log.length >= LONGEST_LOG)
        }
    }

    private suspend fun archive(workspace: SampleWorkspace): JsonObject {
        refusal?.let { throw it }
        when (workspace.state) {
            WorkspaceState.Creating, WorkspaceState.Deleting -> {
                throw SampleRefusal(CONFLICT, "workspace_unavailable", "This cloud workspace cannot be archived yet")
            }

            WorkspaceState.Running, WorkspaceState.Starting -> {
                workspace.archive()
                cloud.change(workspace, WorkspaceState.Stopping)
                // It goes on after the answer.
                CoroutineScope(currentCoroutineContext().minusKey(Job)).launch {
                    delay(stopTime)
                    cloud.sleep(workspace)
                    goOn(workspace)
                }
            }

            else -> {
                workspace.archive()
                cloud.change(workspace)
            }
        }
        return buildJsonObject {
            put("workspace", workspace.document())
            put("teamSharing", 1)
        }
    }

    private suspend fun goOn(workspace: SampleWorkspace) {
        val restart = restarts.remove(workspace) ?: return
        val _ = cloud.routes.getValue(START)(restart)
    }

    private fun SampleWorkspace.archive() {
        fields[ARCHIVED] = JsonPrimitive("${Instant.now()}")
    }

    private companion object {
        const val START = "POST /v1/cloud-v2/workspaces/{id}/start"
        const val ARCHIVED = "archivedAt"
        const val CONFLICT = 409

        /** The computer keeps only so much, from the beginning. */
        const val LONGEST_LOG = 256 * 1024

        const val INSTALL = "pnpm install"
        val INSTALLED =
            arrayOf(
                "Scope: all 14 workspace projects",
                "Lockfile is up to date, resolution step is skipped",
                "Packages: +1284",
                "+++++++++++++++++++++++++++++++++++",
                "Progress: resolved 1284, reused 1280, downloaded 4, added 1284, done",
                "Done in 47.6s",
            )
        val NOT_INSTALLED =
            arrayOf(
                "Scope: all 14 workspace projects",
                " ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with \"frozen-lockfile\"",
                "because pnpm-lock.yaml is not up to date with package.json",
            )
    }
}
