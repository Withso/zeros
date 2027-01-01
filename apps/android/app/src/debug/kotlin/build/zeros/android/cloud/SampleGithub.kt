package build.zeros.android.cloud

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonArrayBuilder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.time.Duration
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.UUID

/**
 * How the [cloud] answers about pull requests, with their checks, their reviews and the merge. What happens to the one
 * in [of] is only at GitHub first, and the app finds it with its next read. It is the only place where a test merges.
 */
internal class SampleGithub(
    private val cloud: SampleCloud,
) {
    private val pulls = mutableMapOf<Pair<SampleWorkspace, String>, SamplePull>()

    private fun SampleWorkspace.key(repository: String? = null) = this to (repository ?: this.repository).lowercase()

    private fun JsonObject.repository(workspace: SampleWorkspace) = text("repository") ?: workspace.repository

    /** Each time the person connects GitHub again, it is another connection. */
    private var connection = 1

    /** Whether the person's GitHub account is connected. */
    var isConnected = true
        set(value) {
            if (value && !field) connection++
            field = value
        }

    /** The rules of the branch turn every merge down. */
    var isMergeBlocked = false

    /** The names of checks that the person's token may not read. */
    val hidden = mutableSetOf<String>()

    /** What the settings of every repository tell an agent, by the kind of its job, such as `fix_errors`. */
    val prompts = mutableMapOf<String, String>()

    private val answers: Map<String, (SampleWorkspace, JsonObject) -> JsonElement> =
        mapOf(
            "gh.repoAccess" to { _, _ -> access() },
            "gh.prList" to
                {
                    workspace,
                    request,
                    ->
                    list(workspace, request.repository(workspace), request.parameters.text("state"))
                },
            "gh.prSync" to
                { workspace, request -> pulls[workspace.key(request.repository(workspace))]?.document() ?: JsonNull },
            "gh.prCommits" to { workspace, request -> JsonArray(pull(workspace, request).commits) },
            "gh.prReviewDiff" to { workspace, request ->
                val pull = pull(workspace, request)
                buildJsonObject {
                    put("headSha", pull.head)
                    put("baseSha", pull.base)
                    put("patch", pull.patch)
                }
            },
            "gh.prMarkReady" to ::ready,
            "gh.prGet" to { workspace, request -> pull(workspace, request).wholeDocument() },
            "gh.prChecks" to { workspace, request -> pull(workspace, request).checks(hidden) },
            "gh.prInlineReview" to { workspace, request -> pull(workspace, request).inlineReview() },
            "gh.prReviews" to { workspace, request -> pull(workspace, request).reviews() },
            "gh.prCheckLog" to { workspace, request -> pull(workspace, request).log(request.checkRun) },
            "gh.prMerge" to ::merge,
        )

    init {
        open(cloud.running, SamplePull.redesign(cloud.running))
        for (repository in cloud.workspaces.map { it.repository }.distinct()) {
            cloud.routes["GET /v1/cloud-v2/organizations/{id}/github/repositories/$repository/pulls"] = {
                if (!isConnected) throw SampleRefusal(CONFLICT, "github_connection_required")
                buildJsonObject { putJsonArray("pullRequests") {} }
            }
        }
        cloud.routes["GET /v1/cloud-v2/workspaces/{id}/github/merged-pulls"] = { throw SampleRefusal(404, "not_found") }
        cloud.routes["POST /v1/cloud-v2/workspaces/{id}/github"] = { answer(cloud.workspace(it), it) }
        cloud.routes["GET /v1/cloud-v2/organizations/{id}/repository-behavior"] = { behavior() }
    }

    /** The pull request of [workspace], which has to have one. */
    fun remove(workspace: SampleWorkspace) {
        pulls.remove(workspace.key())
        workspace.fields["github"] = JsonNull
    }

    fun of(workspace: SampleWorkspace): SamplePull = pulls.getValue(workspace.key())

    /** The branch of [workspace] has [pull] from now on, and the workspace knows it. */
    fun open(
        workspace: SampleWorkspace,
        pull: SamplePull,
    ) {
        pulls[workspace.key(pull.repository)] = pull
        if (workspace.repository.equals(pull.repository, true)) workspace.fields["github"] = pull.known()
        val all = pulls.filterKeys { it.first == workspace }.values
        if (all.size > 1) {
            workspace.fields["repositories"] =
                buildJsonArray {
                    for (one in all) {
                        addJsonObject {
                            put("repository", one.repository)
                            put("github", one.known())
                        }
                    }
                }
        }
    }

    private val SampleRequest.features get() = headers["X-Zeros-Client-Features"].orEmpty()
    private val JsonObject.parameters get() = getValue("params").jsonObject
    private val JsonObject.checkRun get() = parameters.text("checkRunId")

    private fun answer(
        workspace: SampleWorkspace,
        sent: SampleRequest,
    ): JsonObject {
        val request = sent.body
        if (!workspace.canWrite) throw SampleRefusal(CONFLICT, "workspace_read_only")
        val name = request.text("op")
        if (name == "gh.prInlineReview") validateInline(request, workspace)
        val answer = answers[name]
        if (answer == null || request.parameters.keys != PARAMETERS[name].orEmpty()) {
            throw SampleRefusal(UNPROCESSABLE, "invalid_input", "No answer to $name with ${request.parameters.keys}")
        }
        val repository = request.repository(workspace)
        if (!workspace.repository.equals(repository, true) && workspace.key(repository) !in pulls &&
            workspace.repositories.keys.none { it.equals(repository, true) }
        ) {
            throw SampleRefusal(404, "not_found")
        }
        if (!isConnected) throw SampleRefusal(CONFLICT, "github_connection_required")
        val branch = workspace.document().text("branch")
        if (branch.isNullOrEmpty()) {
            throw SampleRefusal(CONFLICT, "github_checkout_unavailable")
        }
        if (name == "gh.prInlineReview" && "expected" in request &&
            request["expected"] != authority(workspace, request.repository(workspace))
        ) {
            throw SampleRefusal(CONFLICT, "github_authorization_changed")
        }
        // An app that doesn't know that some are missing would take the rest for all of them.
        if (name == "gh.prChecks" && hidden.isNotEmpty() && "partial-checks-v1" !in sent.features) {
            throw SampleRefusal(FORBIDDEN, "github_cloud_access_denied")
        }
        val result = answer(workspace, request)
        if (name in REMEMBERED && repository.equals(workspace.repository, true)) remember(workspace)
        return buildJsonObject {
            put("authority", authority(workspace, request.repository(workspace)))
            put("result", result)
        }
    }

    private fun validateInline(
        request: JsonObject,
        workspace: SampleWorkspace,
    ) {
        fun invalid(): Nothing = throw SampleRefusal(UNPROCESSABLE, "invalid_input")
        val number = (request["params"] as? JsonObject)?.get("prNumber") as? JsonPrimitive ?: invalid()
        val repository = Regex("[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}")
        if (number.isString || (number.intOrNull ?: 0) < 1 ||
            request.keys.any { it !in setOf("op", "params", "expected", "repository") } ||
            ("repository" in request && !repository.matches(request.text("repository").orEmpty()))
        ) {
            invalid()
        }
        val expected = request["expected"] ?: return
        if (expected !is JsonObject ||
            expected.keys != authority(workspace, request.repository(workspace)).keys
        ) {
            invalid()
        }
        for ((key, value) in expected) {
            if (value !is JsonPrimitive || !value.isString) invalid()
            val text = value.content
            val valid =
                when (key) {
                    "repository" -> {
                        repository.matches(text)
                    }

                    "repositoryId" -> {
                        text.matches(Regex("[1-9][0-9]{0,15}"))
                    }

                    "branch", "baseBranch" -> {
                        text.length in 1..255 && !text.startsWith("-") && ".." !in text &&
                            text.none { it <= ' ' || it in "\u007f~^:?*[\\" }
                    }

                    else -> {
                        text.length in 1..128
                    }
                }
            if (!valid) invalid()
        }
    }

    /** Everyone hears when the workspace knows something new of its pull request. */
    private fun remember(workspace: SampleWorkspace) {
        val known = pulls[workspace.key()]?.known() ?: return
        if (workspace.fields["github"] == known) return
        workspace.fields["github"] = known
        cloud.change(workspace)
    }

    private fun authority(
        workspace: SampleWorkspace,
        repository: String,
    ) = buildJsonObject {
        put("connectionGeneration", "$connection")
        put("repositoryId", "42")
        put("repository", repository)
        val report =
            if (repository.equals(workspace.repository, true)) {
                workspace.document()["github"] as? JsonObject
            } else {
                pulls[workspace.key(repository)]?.known()
            }
        put("branch", report?.text("branch") ?: workspace.branch)
        put("baseBranch", report?.text("baseBranch") ?: "main")
        put("contextRevision", "1")
    }

    private fun access() =
        buildJsonObject {
            put("state", "ok")
            put("connected", true)
        }

    private fun behavior() =
        buildJsonObject {
            put("repositoryId", "42")
            putJsonObject("settings") { }
            if (prompts.isNotEmpty()) put("prompts", JsonObject(prompts.mapValues { JsonPrimitive(it.value) }))
        }

    private fun pull(
        workspace: SampleWorkspace,
        request: JsonObject,
    ): SamplePull =
        pulls[workspace.key(request.repository(workspace))]?.takeIf {
            "${it.number}" ==
                request.parameters.text("prNumber")
        }
            ?: throw SampleRefusal(CONFLICT, "github_pr_identity_changed")

    private fun list(
        workspace: SampleWorkspace,
        repository: String,
        state: String?,
    ) = JsonArray(
        listOfNotNull(pulls[workspace.key(repository)])
            .filter { state == "all" || (state == "open") == (it.mergedAt == null) }
            .map { it.document() },
    )

    /** Nothing is merged that isn't exactly what the app has read. */
    private fun ready(
        workspace: SampleWorkspace,
        request: JsonObject,
    ): JsonElement {
        val pull = pull(workspace, request)
        if (request["expected"] != authority(workspace, request.repository(workspace))) {
            throw SampleRefusal(CONFLICT, "github_authorization_changed")
        }
        if (request.parameters.text("headSha") != pull.head || request.parameters.text("baseSha") != pull.base ||
            pull.closed || pull.mergedAt != null
        ) {
            throw SampleRefusal(CONFLICT, "github_pr_changed")
        }
        pull.draft = false
        return pull.document()
    }

    private fun merge(
        workspace: SampleWorkspace,
        request: JsonObject,
    ): JsonElement {
        val pull = pull(workspace, request)
        val asked = request.parameters
        if (request["expected"] !=
            authority(workspace, request.repository(workspace))
        ) {
            throw SampleRefusal(CONFLICT, "github_authorization_changed")
        }
        if (asked.text("headSha") != pull.head || asked.text("baseSha") != pull.base) {
            throw SampleRefusal(CONFLICT, "github_pr_changed")
        }
        val method = asked.text("method")
        if (isMergeBlocked || !pull.isReady || method !in SamplePull.METHODS) {
            throw SampleRefusal(CONFLICT, "github_merge_blocked")
        }
        pull.merge(method)
        return buildJsonObject { put("sha", pull.mergeCommit) }
    }

    private companion object {
        const val FORBIDDEN = 403
        const val CONFLICT = 409
        const val UNPROCESSABLE = 422

        /** The server turns down what has any other. */
        val PARAMETERS =
            mapOf(
                "gh.prList" to setOf("state"),
                "gh.prCommits" to setOf("prNumber"),
                "gh.prReviewDiff" to setOf("prNumber"),
                "gh.prMarkReady" to setOf("prNumber", "headSha", "baseSha"),
                "gh.prGet" to setOf("prNumber"),
                "gh.prChecks" to setOf("prNumber"),
                "gh.prInlineReview" to setOf("prNumber"),
                "gh.prReviews" to setOf("prNumber"),
                "gh.prCheckLog" to setOf("prNumber", "checkRunId"),
                "gh.prMerge" to setOf("prNumber", "headSha", "baseSha", "method"),
            )

        /** What the server writes down with the workspace. */
        val REMEMBERED = setOf("gh.prSync", "gh.prGet", "gh.prMerge", "gh.prMarkReady")
    }
}

/** A pull request as it is at GitHub. */
internal class SamplePull(
    val number: Int,
    private val workspace: SampleWorkspace,
    private val title: String,
    private val changedFiles: Int = 1,
    private val additions: Int = 1,
    private val deletions: Int = 0,
    val repository: String = workspace.repository,
) {
    private class Check(
        val name: String,
        val id: Int,
        val startedAt: Instant,
    ) {
        var endedAt: Instant? = null
        var conclusion: String? = null
        var reason: String? = null
        var log: String? = null
    }

    private class Review(
        val author: String,
        val state: String,
        val at: Instant,
        val body: String,
        val kind: String,
    )

    private val address = "https://github.com/$repository"
    private val createdAt = Instant.now()
    private val checks = mutableListOf<Check>()
    private val asked = mutableSetOf<String>()
    private val reviews = mutableListOf<Review>()
    val threads = mutableListOf<JsonObject>()
    var viewer: String? = null
    val annotations = mutableListOf<JsonObject>()
    private var threadCount = 0
    private var latest = createdAt

    /** A clock that stands still in a test still gives successive messages their own times. */
    private fun nextTime(): Instant = maxOf(Instant.now(), latest.plusMillis(1)).also { latest = it }

    /** The last commit of its branch, and the one of its [baseBranch] that it is compared with. */
    var head = commit()
        private set
    val base = commit()
    var baseBranch = "main"

    /** The [baseBranch] changed the same lines since. */
    var hasConflicts = false
    var optional = emptySet<String>()

    /** How it was merged. Null as long as it isn't. */
    var mergedBy: String? = null
        private set
    var mergedAt: Instant? = null
        private set
    var mergeCommit: String? = null
        private set

    val isReady: Boolean get() =
        mergedAt == null && !draft && !closed && !hasConflicts &&
            checks.all { it.name in optional || it.conclusion == "success" } &&
            reviews.filter { it.kind == "review" && it.state != "commented" }.associateBy { it.author }.values.none {
                it.state ==
                    "changes_requested"
            }

    /** A check that runs since [ago]. */
    fun start(
        name: String,
        ago: Duration = Duration.ZERO,
    ) {
        checks.removeAll { it.name == name }
        checks += Check(name, id = FIRST_CHECK + checks.size, Instant.now() - ago)
    }

    /** The check ends after [time]. */
    fun skip(name: String) {
        end(name, Duration.ZERO, "skipped")
    }

    fun pass(
        name: String,
        time: Duration,
    ) {
        end(name, time, "success")
    }

    fun fail(
        name: String,
        time: Duration,
        reason: String? = null,
        /** As GitHub writes it. Null for one that is too long. */
        log: String? = null,
    ) {
        val check = end(name, time, "failure")
        check.reason = reason
        check.log = log
    }

    /** The reviews of these people are wanted. */
    fun ask(vararg people: String) {
        asked += people
    }

    fun review(
        author: String,
        state: String,
        body: String = "",
    ) {
        asked -= author
        reviews += Review(author, state, nextTime(), body, "review")
    }

    fun comment(
        author: String,
        body: String,
    ) {
        reviews += Review(author, "commented", nextTime(), body, "comment")
    }

    fun thread(
        path: String,
        line: Int?,
        vararg messages: Pair<String?, String>,
        bots: Set<String> = emptySet(),
        side: String = "RIGHT",
        startLine: Int? = null,
        originalLine: Int? = line,
        originalStartLine: Int? = startLine,
        resolved: Boolean = false,
        outdated: Boolean = false,
    ) {
        if (path.contains('\\') || path.any { it < ' ' } || Regex("^[A-Za-z]:").containsMatchIn(path) ||
            path.split('/').any { it.isEmpty() || it == "." || it == ".." }
        ) {
            return
        }
        val first = ++threadCount * 100
        val now = nextTime().toEpochMilli()
        var bytes = 0
        val comments =
            messages
                .take(50)
                .mapIndexed { index, (author, text) ->
                    val id = first + index
                    buildJsonObject {
                        put("id", "comment-$id")
                        put("databaseId", id)
                        putJsonObject("author") {
                            put("login", author ?: "Deleted account")
                            put("avatarUrl", JsonNull)
                            put("kind", if (author in bots || author?.endsWith("[bot]") == true) "bot" else "human")
                        }
                        put("body", text.take(60_000))
                        put("url", "$url#discussion_r$id")
                        put("createdAt", now + index)
                        put("updatedAt", now + index)
                        put("editedAt", JsonNull)
                        put("commitSha", head)
                    }
                }.takeWhile {
                    bytes += it.toString().encodeToByteArray().size
                    bytes <= 256 * 1024
                }
        threads +=
            buildJsonObject {
                put("id", "thread-$first")
                put("path", path)
                put("side", side)
                put("startLine", startLine)
                put("line", line)
                put("originalStartLine", originalStartLine)
                put("originalLine", originalLine)
                put("isResolved", resolved)
                put("isOutdated", outdated)
                put("canResolve", !resolved)
                put("canUnresolve", resolved)
                put("comments", JsonArray(comments))
                put("commentsTruncated", comments.size < messages.size)
            }
    }

    fun inlineReview(): JsonObject {
        var bytes = 0
        val shown =
            threads.take(500).takeWhile {
                bytes += it.toString().encodeToByteArray().size
                bytes <= 1536 * 1024
            }
        var annotationBytes = 0
        val included =
            annotations.take(1000).takeWhile {
                annotationBytes += it.toString().encodeToByteArray().size
                annotationBytes <= 512 * 1024
            }
        return buildJsonObject {
            put("headSha", head)
            put("baseSha", base)
            put("threads", JsonArray(shown))
            put("threadsTruncated", shown.size < threads.size)
            put("annotations", JsonArray(included))
            put("annotationsTruncated", included.size < annotations.size)
            put("annotationError", JsonNull)
            val login = viewer
            if (login == null) {
                put("viewer", JsonNull)
            } else {
                putJsonObject("viewer") {
                    put("login", login)
                    put("avatarUrl", JsonNull)
                }
            }
        }
    }

    /** One more commit, for which every check runs again. */
    fun push() {
        head = commit()
        checks.map { it.name }.forEach { start(it) }
    }

    /** Somebody merges it, in the app or anywhere else. */
    fun merge(method: String? = "squash") {
        mergedBy = method
        // GitHub tells no more than the second.
        mergedAt = Instant.now().truncatedTo(ChronoUnit.SECONDS)
        mergeCommit = commit()
    }

    /** The rest of the checks of [redesign] passes, and who was asked approves it. */
    fun becomeReady() {
        pass(SIMULATOR, Duration.ofSeconds(242))
        pass(ANDROID, Duration.ofSeconds(218))
        asked.toList().forEach { review(it, "approved") }
    }

    /** One of the checks of [redesign] fails. */
    fun failOnSimulator() = fail(SIMULATOR, Duration.ofSeconds(192), "2 of 51 tests failed.", FAILED_LOG)

    private fun end(
        name: String,
        time: Duration,
        conclusion: String,
    ): Check =
        checks.first { it.name == name }.also {
            it.conclusion = conclusion
            it.endedAt = it.startedAt + time
        }

    var draft = false
    var closed = false
    var body = ""
    var patch = ""
    var commits = emptyList<JsonObject>()
    private val state get() =
        when {
            mergedAt != null -> "merged"
            closed -> "closed"
            draft -> "draft"
            else -> "ready"
        }

    private val url get() = "$address/pull/$number"

    /** What the workspace itself tells about it. */
    fun known(): JsonObject =
        buildJsonObject {
            put("repositoryId", "42")
            put("branch", workspace.branch)
            put("baseBranch", baseBranch)
            put("headSha", JsonNull)
            put("prNumber", number)
            put("prState", state)
            put("prUrl", url)
            put("prTitle", title)
        }

    /** One of a list, for which GitHub works nothing out. */
    fun document(): JsonObject =
        buildJsonObject {
            put("number", number)
            put("url", url)
            put("state", state)
            put("title", title)
            put("body", body)
            put("authorLogin", "ada")
            put("authorAvatarUrl", JsonNull)
            put("baseBranch", baseBranch)
            put("headBranch", workspace.branch)
            put("headSha", head)
            put("baseSha", base)
            put("headRepository", repository)
            put("mergeableState", "unknown")
            put("isMergeable", JsonNull)
            put("createdAt", createdAt.toEpochMilli())
            put("updatedAt", createdAt.toEpochMilli())
            put("mergedAt", mergedAt?.toEpochMilli())
            put("mergeCommitSha", mergeCommit)
            putJsonArray("requestedReviewers") { asked.forEach { addPerson(it) } }
            putJsonArray("assignees") { }
            putJsonArray("labels") { }
            put("baseRepositoryPrivate", true)
        }

    fun wholeDocument(): JsonObject = JsonObject(document() + more())

    /** What only a question for this one brings. */
    private fun more() =
        buildJsonObject {
            put(
                "mergeableState",
                when {
                    mergedAt != null -> "unknown"

                    hasConflicts -> "dirty"

                    isReady && checks.any { it.conclusion == "failure" } -> "unstable"

                    isReady -> "clean"

                    // Every check is one that the branch requires.
                    else -> "blocked"
                },
            )
            put("isMergeable", if (mergedAt == null) JsonPrimitive(!hasConflicts) else JsonNull)
            put("additions", additions)
            put("deletions", deletions)
            put("changedFiles", changedFiles)
            put("canMerge", true)
            putJsonArray("allowedMergeMethods") { METHODS.forEach { add(JsonPrimitive(it)) } }
            put("reviewDecision", JsonNull)
            put("mergeQueue", JsonNull)
            put("autoMerge", JsonNull)
        }

    /** All of them without the [hidden] ones. */
    fun checks(hidden: Set<String>): JsonObject =
        buildJsonObject {
            val (unseen, checks) = checks.partition { it.name in hidden }
            put("checks", JsonArray(checks.map { it.document() }))
            putJsonArray("deployments") { }
            put("total", checks.size)
            put("passed", checks.count { it.conclusion == "success" })
            put("failed", checks.count { it.conclusion == "failure" })
            put("pending", checks.count { it.conclusion == null })
            if (hidden.isNotEmpty()) {
                putJsonObject("partial") {
                    putJsonArray("refused") { }
                    put("unseen", JsonArray(unseen.map { JsonPrimitive(it.name) }))
                }
            }
        }

    private fun Check.document() =
        buildJsonObject {
            put("name", name)
            put("checkRunId", id)
            put("status", if (endedAt == null) "in_progress" else "completed")
            put("conclusion", conclusion)
            put("detailsUrl", "$address/actions/runs/7/job/$id")
            put("startedAt", startedAt.toEpochMilli())
            put("completedAt", endedAt?.toEpochMilli())
            put("rerunnable", true)
            put("required", name !in optional)
            reason?.let { put("reason", it) }
        }

    /** The oldest first. */
    fun reviews(): JsonArray =
        buildJsonArray {
            reviews.forEachIndexed { index, review ->
                addJsonObject {
                    put("kind", review.kind)
                    put("id", index + 1)
                    put("author", review.author)
                    put("authorAvatarUrl", JsonNull)
                    put("state", review.state)
                    put("body", review.body)
                    val tag = if (review.kind == "review") "pullrequestreview" else "issuecomment"
                    put("url", "$url#$tag-${index + 1}")
                    put("createdAt", review.at.toEpochMilli())
                    put("editedAt", JsonNull)
                }
            }
        }

    fun log(checkRunId: String?): JsonObject =
        buildJsonObject {
            put("log", checks.first { "${it.id}" == checkRunId }.log)
            put("truncated", false)
        }

    private fun JsonArrayBuilder.addPerson(login: String) {
        addJsonObject {
            put("login", login)
            put("avatarUrl", JsonNull)
        }
    }

    companion object {
        val METHODS = listOf("squash", "rebase", "merge")
        private const val FIRST_CHECK = 101

        /** The checks of [redesign] that still run. */
        const val SIMULATOR = "Simulator UI"
        const val ANDROID = "Android build"

        /** The one that is there from the start. */
        fun redesign(workspace: SampleWorkspace): SamplePull =
            SamplePull(
                number = checkNotNull(workspace.pullRequest),
                workspace = workspace,
                title = "Working rows use the run stream",
                changedFiles = 5,
                additions = 149,
                deletions = 105,
            ).apply {
                val ended = mapOf("Unit tests" to 48L, "Lint" to 9L, "Secrets" to 6L)
                for ((name, seconds) in ended) {
                    start(name, ago = Duration.ofSeconds(124))
                    pass(name, Duration.ofSeconds(seconds))
                }
                start(SIMULATOR, ago = Duration.ofSeconds(124))
                start(ANDROID, ago = Duration.ofSeconds(100))
                ask("Maya")
            }

        /** What a job writes that ran the tests of the app on a simulator. */
        private val FAILED_LOG =
            """
            2026-01-15T09:12:01.1000000Z ##[group]Run pnpm test:ui
            2026-01-15T09:12:01.2000000Z ##[command]pnpm test:ui
            2026-01-15T09:12:01.3000000Z ##[endgroup]
            2026-01-15T09:14:40.0000000Z RunStreamUITests: 49 passed
            2026-01-15T09:14:58.0000000Z testLoaderKeepsItsPace: 95 ms expected, 132 ms measured
            2026-01-15T09:15:11.0000000Z testRowKeepsItsHeight: 44 expected, 48 measured
            2026-01-15T09:15:13.0000000Z 2 of 51 tests failed.
            2026-01-15T09:15:13.1000000Z ##[error]Process completed with exit code 1.
            """.trimIndent()

        private fun commit() =
            UUID
                .randomUUID()
                .toString()
                .replace("-", "")
                .padEnd(COMMIT, '0')

        private const val COMMIT = 40
    }
}
