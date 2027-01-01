package build.zeros.core.pulls

import build.zeros.core.CloudClient
import build.zeros.core.FakeSavedReads
import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.Placement
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import build.zeros.core.WorkspacePullRequest
import build.zeros.core.auth.AccountKey
import build.zeros.core.auth.exception
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.IOException
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.assertEquals

/**
 * The server's side of one pull request. It is the only thing these tests ever merge, and it checks a merge as strictly
 * as the real one.
 */
internal class FakeGithub {
    private class Refusal(
        val status: Int?,
        val code: String,
    )

    var isOnline = true
    val oldAuthority = mutableSetOf<String>()
    val replacedConnection = mutableSetOf<String>()

    /** What `gh.prGet` answers, or nothing where the branch has no pull request. */
    var pull: JsonObject? = pull()
    var checks = checks()
    var commits = "[]"
    var reviews = "[]"
    var inline = """{"headSha":"$HEAD","baseSha":"$BASE","threads":[],"threadsTruncated":false}"""
    var log = """{"log":null,"truncated":false}"""

    /** Raised by whatever changes the connection or the checkout. */
    var connection = "connection-1"

    /** What the next requests of one kind answer instead. */
    private val refusals = mutableMapOf<String, MutableList<Refusal>>()

    /** Requests of these kinds wait for it. */
    val holds = mutableMapOf<String, CompletableDeferred<Unit>>()

    /** Requests of these kinds are carried out, but their answers get lost. */
    val lost = mutableSetOf<String>()

    /** The bodies of all requests. */
    val bodies = mutableListOf<JsonObject>()
    val asked: List<String> get() = bodies.map { it.op }
    var patience: Duration? = null
        private set

    /** What the app said that it understands, with the last request of each kind. */
    val features = mutableMapOf<String, String?>()
    var merges = 0
        private set

    val client = CloudClient("https://api.example.com", ::send)

    /** Without a [status], no answer comes. */
    fun refuse(
        op: String,
        status: Int?,
        code: String = "",
        times: Int = 1,
    ) {
        repeat(times) { refusals.getOrPut(op) { mutableListOf() } += Refusal(status, code) }
    }

    /** How often each kind was asked since the last time this was. */
    fun news(): Map<String, Int> = asked.groupingBy { it }.eachCount().also { bodies.clear() }

    private val JsonObject.op get() = getValue("op").jsonPrimitive.content

    private suspend fun send(request: HttpRequest): HttpResponse {
        assertEquals("https://api.example.com/v1/cloud-v2/workspaces/${WORKSPACE.workspaceId}/github", request.url)
        val body = WireJson.parseToJsonElement(checkNotNull(request.body).decodeToString()).jsonObject
        bodies += body
        patience = request.patience
        features[body.op] = request.headers["X-Zeros-Client-Features"]
        if (!isOnline) throw IOException()
        val result = refusals[body.op]?.removeFirstOrNull()?.let { refuse(it) } ?: answer(body)
        holds[body.op]?.await()
        if (body.op in lost || !isOnline) throw IOException()
        val generation = if (body.op in replacedConnection) "other" else connection
        val current = body.op !in oldAuthority
        val answer = """{"authority":${authority(generation)},"authorityCurrent":$current,"result":$result}"""
        return HttpResponse(200, emptyMap(), answer.encodeToByteArray())
    }

    private fun refuse(refusal: Refusal): Nothing {
        val status = refusal.status ?: throw IOException()
        val error = """{"error":{"code":"${refusal.code}","message":"No."}}"""
        throw HttpResponse(status, emptyMap(), error.encodeToByteArray()).exception(NOW)
    }

    private fun answer(body: JsonObject): JsonElement =
        when (body.op) {
            "gh.prSync" -> {
                pull ?: JsonNull
            }

            "gh.prGet" -> {
                pull ?: refuse(Refusal(409, "github_pr_identity_changed"))
            }

            "gh.prChecks" -> {
                WireJson.parseToJsonElement(checks)
            }

            "gh.prInlineReview" -> {
                WireJson.parseToJsonElement(inline)
            }

            "gh.prCommits" -> {
                WireJson.parseToJsonElement(commits)
            }

            "gh.prMarkReady" -> {
                val current = checkNotNull(pull)
                val params = body.getValue("params").jsonObject
                if (body["expected"] != authority()) refuse(Refusal(409, "github_authorization_changed"))
                if (params["headSha"] != current["headSha"] || params["baseSha"] != current["baseSha"]) {
                    refuse(Refusal(409, "github_pr_changed"))
                }
                current.with(""""state":"ready"""").also { pull = it }
            }

            "gh.prReviews" -> {
                WireJson.parseToJsonElement(reviews)
            }

            "gh.prCheckLog" -> {
                WireJson.parseToJsonElement(log)
            }

            "gh.prMerge" -> {
                merge(body)
            }

            else -> {
                error("Nothing asks for ${body.op}")
            }
        }

    private fun merge(body: JsonObject): JsonElement {
        val pull = checkNotNull(pull)
        val params = body.getValue("params").jsonObject
        if (body["expected"] != authority()) refuse(Refusal(409, "github_authorization_changed"))
        if (params["headSha"] != pull["headSha"] || params["baseSha"] != pull["baseSha"]) {
            refuse(Refusal(409, "github_pr_changed"))
        }
        if (pull.getValue("state").jsonPrimitive.content != "ready") refuse(Refusal(409, "github_merge_blocked"))
        merges++
        this.pull = pull.with(""""state":"merged","mergedAt":${NOW.toEpochMilli()}""")
        return WireJson.parseToJsonElement("""{"sha":"$MERGED"}""")
    }

    private fun authority(generation: String = connection) =
        json(
            """
            "connectionGeneration":"$generation","repositoryId":"42","repository":"withso/zeros",
            "branch":"run-stream","baseBranch":"main","contextRevision":"boot-1:1","later":"kept"
            """,
        )

    companion object {
        val NOW: Instant = Instant.parse("2026-12-26T10:00:00Z")
        val WORKSPACE = WorkspaceAddress(Placement.Cloud, "organization", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        const val HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        const val NEW_HEAD = "cccccccccccccccccccccccccccccccccccccccc"
        const val BASE = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        private const val MERGED = "dddddddddddddddddddddddddddddddddddddddd"
        val known =
            WorkspacePullRequest(
                headSha = null,
                number = 412,
                state = "ready",
                url = "https://github.com/withso/zeros/pull/412",
                title = "Working rows",
                branch = "run-stream",
                baseBranch = "main",
            )

        private fun json(fields: String): JsonObject = WireJson.parseToJsonElement("{$fields}").jsonObject

        fun JsonObject.with(fields: String): JsonObject = JsonObject(this + json(fields))

        /** As the server sends it, all of its fields. */
        fun pull(fields: String = ""): JsonObject =
            json(
                """
                "number":412,"url":"https://github.com/withso/zeros/pull/412","state":"ready",
                "title":"Working rows use the run stream","body":"","authorLogin":"arun","authorAvatarUrl":null,
                "baseBranch":"main","headBranch":"run-stream","headSha":"$HEAD","baseSha":"$BASE",
                "headRepository":"withso/zeros","mergeableState":"clean","isMergeable":true,"createdAt":0,"updatedAt":0,
                "mergedAt":null,"mergeCommitSha":null,"additions":149,"deletions":105,"changedFiles":5,
                "requestedReviewers":[],"assignees":[],"labels":[],"baseRepositoryPrivate":true,"canMerge":true,
                "allowedMergeMethods":["squash","merge"],"reviewDecision":null,"mergeQueue":null,"autoMerge":null
                """,
            ).let { if (fields.isEmpty()) it else it.with(fields) }

        fun check(
            name: String,
            conclusion: String? = "success",
            status: String = if (conclusion == null) "in_progress" else "completed",
            seconds: Int = 48,
            fields: String = "",
        ): String {
            val start = NOW.toEpochMilli()
            val end = if (conclusion == null) null else start + seconds * 1000
            val said = conclusion?.let { "\"$it\"" }
            return """{"name":"$name","checkRunId":1,"status":"$status","conclusion":$said,"detailsUrl":null,
                "startedAt":$start,"completedAt":$end,"rerunnable":true$fields}"""
        }

        fun checks(
            vararg all: String,
            total: Int = all.size,
            failed: Int = 0,
            pending: Int = 0,
            expected: String? = null,
            fields: String = "",
        ): String =
            """{"checks":[${all.joinToString()}],"deployments":[],"total":$total,"passed":0,"failed":$failed,
                "pending":$pending${expected?.let { ""","expected":[{"name":"$it"}]""" }.orEmpty()}$fields}"""

        /** The [fields] of checks of which a token may not read all. */
        fun partial(
            refused: List<String> = listOf("actions", "statuses"),
            unseen: List<String> = emptyList(),
        ): String {
            val (reads, names) = listOf(refused, unseen).map { all -> all.joinToString { "\"$it\"" } }
            return ""","partial":{"refused":[$reads],"unseen":[$names]}"""
        }

        fun review(
            author: String,
            state: String,
            at: Int,
            kind: String = "review",
        ): String =
            """{"kind":"$kind","id":$at,"author":"$author","authorAvatarUrl":null,"state":"$state","body":"","url":"",
                "createdAt":$at,"editedAt":null}"""
    }
}

internal fun FakeGithub.page(
    scope: CoroutineScope,
    known: WorkspacePullRequest? = FakeGithub.known,
    isViewOnly: Boolean = false,
    isOneOfSeveral: Boolean = false,
    saved: FakeSavedReads = FakeSavedReads(),
    local: LocalBranch? = null,
) = PullRequestPage(
    place = PullRequestPlace(FakeGithub.WORKSPACE, "withso/zeros", isOneOfSeveral, known),
    isViewOnly = isViewOnly,
    account = AccountKey("alpha", "me"),
    client = client,
    saved = saved,
    scope = scope,
    clock = Clock.fixed(FakeGithub.NOW, ZoneOffset.UTC),
    local = local,
)
