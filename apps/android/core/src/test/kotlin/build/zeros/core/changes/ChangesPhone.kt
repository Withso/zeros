package build.zeros.core.changes

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.Fixtures
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceListResponse
import build.zeros.core.WorkspaceState
import build.zeros.core.auth.exception
import build.zeros.core.link.LinkState
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.io.IOException
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset

/** One workspace with everything that answers for it. */
@OptIn(ExperimentalCoroutinesApi::class)
internal class ChangesPhone(
    val test: TestScope,
) {
    val workspace =
        MutableStateFlow(
            Fixtures.read<WorkspaceListResponse>("workspaces-list-shared-page").workspaces.first().let {
                it.copy(
                    creatorUserId = ME,
                    branch = "zeros/topic",
                    state = ServerValue.Known(WorkspaceState.Running),
                    readOnly = null,
                    capabilities = it.capabilities.copy(githubPullRequests = 1),
                )
            },
        )
    val link = MutableStateFlow(LinkState.Open)
    val isWorking = MutableStateFlow(false)
    var instructions: String? = null

    /** What a tap asks for has begun when the call returns. */
    val scope = test.backgroundScope + UnconfinedTestDispatcher(test.testScheduler)

    /** Every request to the computer, as `git.diff worktree-vs-base` or `file.read path`. */
    val asked = mutableListOf<String>()
    val fields = mutableListOf<JsonObject>()

    /** What the computer answers, by the same names or only by the first word. */
    val answers = mutableMapOf<String, suspend () -> String>()

    /** What the server answers, by the last part of the path. */
    val routes = mutableMapOf<String, suspend () -> String>()
    var beforeWorkspace: suspend () -> Unit = {}
    var workspaceReply: Workspace? = null
    val posted = mutableListOf<Pair<String, String>>()

    /** Goes on with the time of the test. [skipped] is what passed while the phone slept. */
    val clock =
        object : Clock() {
            override fun instant(): Instant = NOW.plusMillis(test.testScheduler.currentTime + skipped)

            override fun getZone(): ZoneId = ZoneOffset.UTC

            override fun withZone(zone: ZoneId): Clock = this
        }
    var skipped = 0L

    val client = CloudClient("https://api.example.com", ::send)
    val computer =
        WorkspaceComputer { name, fields ->
            this.fields += fields
            val about =
                listOf(
                    "filePath",
                    "path",
                    "mode",
                ).firstNotNullOfOrNull { fields[it]?.jsonPrimitive?.contentOrNull }
            val key = listOfNotNull(name, about).joinToString(" ")
            asked += key
            val answer = answers[key] ?: answers[name] ?: throw CloudFailure(CloudFailure.Reason.Unreachable)
            WireJson.parseToJsonElement(answer())
        }

    init {
        answer("git.status", status())
        answer("git.hasChanges", """{"hasChanges":true}""")
    }

    fun answer(
        name: String,
        json: String,
    ) {
        answers[name] = { json }
    }

    fun refuse(
        name: String,
        code: String? = null,
    ) {
        val reason = if (code == null) CloudFailure.Reason.Unreachable else CloudFailure.Reason.Refused
        answers[name] = { throw CloudFailure(reason, code = code) }
    }

    fun sleep(viewer: String = ME): WorkspaceSleep =
        WorkspaceSleep(workspace, viewer, link, client, scope, clock).also { test.runCurrent() }

    fun changes(sleep: WorkspaceSleep = sleep()): WorkspaceChanges =
        WorkspaceChanges(
            workspace = workspace,
            sleep = sleep,
            client = client,
            computer = computer,
            isWorking = isWorking,
            instructions = { instructions },
            scope = scope,
            parsing = StandardTestDispatcher(test.testScheduler),
        ).also { test.runCurrent() }

    fun git(): WorkspaceGit = WorkspaceGit(computer, workspace.value.id, StandardTestDispatcher(test.testScheduler))

    fun change(change: Workspace.() -> Workspace) {
        workspace.value = workspace.value.change()
        test.runCurrent()
    }

    private suspend fun send(request: HttpRequest): HttpResponse {
        if (request.method == "GET" && request.url.endsWith("/${workspace.value.id}")) {
            beforeWorkspace()
            val body = WireJson.encodeToString(build.zeros.core.WorkspaceResponse(workspaceReply ?: workspace.value))
            return HttpResponse(200, emptyMap(), body.encodeToByteArray())
        }
        val route = request.url.substringAfterLast('/')
        posted += route to request.body.orEmpty().decodeToString()
        val body = routes[route]?.invoke() ?: throw IOException()
        return HttpResponse(200, emptyMap(), body.encodeToByteArray())
    }

    private fun ByteArray?.orEmpty() = this ?: ByteArray(0)

    companion object {
        const val ME = "me"
        val NOW: Instant = Instant.parse("2036-01-01T00:00:00Z")

        fun refused(
            status: Int,
            code: String,
        ): Nothing =
            throw HttpResponse(status, emptyMap(), """{"error":{"code":"$code"},"code":"$code"}""".encodeToByteArray())
                .exception(Instant.EPOCH)

        fun status(
            untracked: List<String> = emptyList(),
            conflicted: List<String> = emptyList(),
            extra: String = "",
        ): String {
            val conflicts = conflicted.joinToString(",") { """{"path":"$it","status":"conflicted"}""" }
            val new = untracked.joinToString(",") { "\"$it\"" }
            return """{"staged":[],"unstaged":[],"untracked":[$new],"conflicted":[$conflicts]$extra}"""
        }

        /** Each file as `path +additions -deletions`. */
        fun diff(vararg files: String): String =
            files.joinToString(",", """{"files":[""", "]}") {
                val (path, additions, deletions) = it.split(' ')
                """{"path":"$path","status":"modified","additions":${additions.drop(
                    1,
                )},"deletions":${deletions.drop(1)}}"""
            }

        fun patch(vararg lines: String): String {
            val text = lines.joinToString("\\n", postfix = "\\n") { it.replace("\"", "\\\"") }
            return """{"files":[],"patch":"$text"}"""
        }

        fun file(
            path: String,
            change: FileChange = FileChange.Modified,
        ) = ChangedFile(path, ServerValue.Known(change))
    }
}

internal val ChangesState.names: List<String>? get() = files?.files?.map { it.path }

internal fun JsonObject.text(name: String): String? = this[name]?.jsonPrimitive?.contentOrNull
