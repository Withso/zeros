package build.zeros.core.pulls

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.nullable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.time.Duration

/** The pull requests of one repository of a workspace. The server answers while the workspace sleeps, too. */
internal class Github(
    private val client: CloudClient,
    private val workspace: WorkspaceAddress,
    /** Null where the workspace has only one. */
    private val repository: String?,
) {
    /** The one of the workspace's branch, if there is any. */
    suspend fun find(): GithubPull? = ask("gh.prSync", GithubParams(), GithubPull.serializer().nullable).result

    suspend fun pull(number: Int): GithubReply<GithubPull> {
        val reply = ask("gh.prGet", GithubParams(number), GithubPull.serializer())
        if (reply.result.number != number) throw CloudFailure(CloudFailure.Reason.Unreadable)
        return reply
    }

    suspend fun commits(number: Int): GithubReply<List<PullCommit>> =
        ask("gh.prCommits", GithubParams(number), ListSerializer(PullCommit.serializer()))

    suspend fun markReady(seen: GithubReply<GithubPull>): GithubReply<GithubPull> {
        val pull = seen.result
        val params = GithubParams(pull.number, headSha = pull.headSha, baseSha = pull.baseSha)
        return ask("gh.prMarkReady", params, GithubPull.serializer(), expected = seen.authority)
    }

    suspend fun diff(number: Int): GithubReply<GithubDiff> =
        ask("gh.prReviewDiff", GithubParams(number), GithubDiff.serializer())

    suspend fun checks(number: Int): GithubReply<GithubChecks> =
        ask("gh.prChecks", GithubParams(number), GithubChecks.serializer(), feature = PARTIAL_CHECKS)

    /** The oldest first, with the ordinary comments between them. */
    suspend fun reviews(number: Int): GithubReply<List<GithubReview>> =
        ask("gh.prReviews", GithubParams(number), ListSerializer(GithubReview.serializer()))

    suspend fun inlineReview(number: Int): GithubReply<GithubInlineReview> =
        ask("gh.prInlineReview", GithubParams(number), GithubInlineReview.serializer())

    suspend fun log(
        number: Int,
        checkRunId: Long,
    ): GithubReply<GithubLog> = ask("gh.prCheckLog", GithubParams(number, checkRunId), GithubLog.serializer())

    /** Merges exactly what [seen] shows. The server refuses when anything about it changed since that read. */
    suspend fun merge(
        seen: GithubReply<GithubPull>,
        method: MergeMethod,
    ): GithubReply<GithubMerge> {
        val pull = seen.result
        val params = GithubParams(pull.number, headSha = pull.headSha, baseSha = pull.baseSha, method = method)
        return ask("gh.prMerge", params, GithubMerge.serializer(), expected = seen.authority, feature = MERGED_PULLS)
    }

    private suspend fun <T> ask(
        op: String,
        params: GithubParams,
        result: KSerializer<T>,
        expected: JsonObject? = null,
        feature: String? = null,
    ): GithubReply<T> {
        val body = WireJson.encodeToString(GithubRequest(op, params, expected, repository))
        return client.post(workspace, "github", body, GithubReply.serializer(result), PATIENCE, feature)
    }

    private companion object {
        /** One answer can take the server several calls to GitHub, each of up to 15 seconds. */
        val PATIENCE: Duration = Duration.ofSeconds(60)

        /** Without it, a token that may not read every check gets none at all. */
        const val PARTIAL_CHECKS = "partial-checks-v1"
    }
}

/** The server refuses a request with a field it doesn't know, so what isn't used is left out. */
@Serializable
internal class GithubRequest(
    val op: String,
    val params: GithubParams,
    val expected: JsonObject? = null,
    val repository: String? = null,
)

@Serializable
internal class GithubParams(
    val prNumber: Int? = null,
    val checkRunId: Long? = null,
    val headSha: String? = null,
    val baseSha: String? = null,
    val method: MergeMethod? = null,
)

@Serializable
internal class GithubReply<T>(
    /** For whom and which branch this was read. A write sends it back as it came. */
    val authority: JsonObject,
    val result: T,
    val authorityCurrent: Boolean = true,
) {
    /** Another one stands for another GitHub account. */
    val connection: String? get() = (authority["connectionGeneration"] as? JsonPrimitive)?.contentOrNull
}

@Serializable
internal enum class GithubPullState {
    /** Open and no draft. It says nothing about whether it can be merged. */
    @SerialName("ready")
    Ready,

    @SerialName("draft")
    Draft,

    @SerialName("merged")
    Merged,

    @SerialName("closed")
    Closed,
}

@Serializable
internal data class GithubPull(
    val number: Int,
    val url: String,
    val state: ServerValue<GithubPullState>,
    val title: String,
    val authorLogin: String?,
    val baseBranch: String,
    val headBranch: String,
    val headSha: String,
    val baseSha: String,
    /** GitHub's own word, such as `dirty` for conflicts. */
    val mergeableState: String?,
    /** Null while GitHub is still working it out. */
    val isMergeable: Boolean?,
    /** In milliseconds. */
    val mergedAt: Long?,
    val changedFiles: Int?,
    val additions: Int?,
    val deletions: Int?,
    val requestedReviewers: List<GithubPerson>?,
    val canMerge: Boolean?,
    /** Null where the server couldn't read them. */
    val allowedMergeMethods: List<ServerValue<MergeMethod>>?,
    val mergeQueue: JsonObject?,
    val autoMerge: JsonObject?,
    val body: String? = null,
    val reviewDecision: String? = null,
)

@Serializable
public data class PullCommit(
    val abbreviatedSha: String,
    val message: String,
    val date: Long,
)

@Serializable
internal data class GithubPerson(
    val login: String,
)

@Serializable
internal enum class GithubCheckStatus {
    @SerialName("queued")
    Queued,

    @SerialName("in_progress")
    InProgress,

    @SerialName("completed")
    Completed,

    @SerialName("waiting")
    Waiting,

    @SerialName("requested")
    Requested,

    @SerialName("pending")
    Pending,

    @SerialName("failure")
    Failure,
}

@Serializable
internal enum class GithubConclusion {
    @SerialName("success")
    Success,

    @SerialName("neutral")
    Neutral,

    @SerialName("skipped")
    Skipped,

    @SerialName("action_required")
    ActionRequired,

    @SerialName("failure")
    Failure,

    @SerialName("cancelled")
    Cancelled,

    @SerialName("timed_out")
    TimedOut,

    @SerialName("startup_failure")
    StartupFailure,

    @SerialName("stale")
    Stale,

    @SerialName("error")
    Error,
}

@Serializable
internal data class GithubCheck(
    val name: String,
    /** Null for the older kind of checks, which have no log and no times either. */
    val checkRunId: Long?,
    val status: ServerValue<GithubCheckStatus>,
    val conclusion: ServerValue<GithubConclusion>?,
    val detailsUrl: String?,
    /** In milliseconds. */
    val startedAt: Long?,
    val completedAt: Long?,
    /** A job of GitHub Actions. No other check has a log. */
    val rerunnable: Boolean?,
    /** Null where the rules of the branch couldn't be read, which is never the same as no. */
    val required: Boolean?,
    /** Why it failed, in plain text. */
    val reason: String?,
)

@Serializable
internal data class GithubChecks(
    val checks: List<GithubCheck>,
    val total: Int,
    val failed: Int,
    val pending: Int,
    /** What the branch requires and nobody started yet. */
    val expected: List<GithubExpectedCheck>?,
    /** The person's token may not read every check, so nothing here says that there are no others. */
    val partial: GithubPartialChecks?,
)

@Serializable
internal data class GithubPartialChecks(
    val refused: List<ServerValue<CheckPermission>>,
    /** What the branch requires and isn't in the list, whether it was started or not. */
    val unseen: List<String>,
)

@Serializable
internal data class GithubExpectedCheck(
    val name: String,
)

@Serializable
internal enum class GithubReviewKind {
    @SerialName("review")
    Review,

    @SerialName("comment")
    Comment,
}

@Serializable
internal data class GithubReview(
    val kind: ServerValue<GithubReviewKind>,
    val id: Long,
    val author: String,
    val body: String,
    val url: String?,
    val state: ServerValue<ReviewVerdict>,
    /** In milliseconds. */
    val createdAt: Long,
)

@Serializable
internal data class GithubInlineReview(
    val headSha: String,
    val baseSha: String,
    val threads: List<GithubThread>,
    val threadsTruncated: Boolean,
)

@Serializable
internal enum class GithubSide { LEFT, RIGHT }

@Serializable
internal data class GithubThread(
    val id: String,
    val path: String,
    val side: ServerValue<GithubSide>,
    val line: Int?,
    val startLine: Int?,
    val originalStartLine: Int?,
    val isResolved: Boolean,
    val isOutdated: Boolean,
    val comments: List<GithubComment>,
    val commentsTruncated: Boolean,
)

@Serializable
internal data class GithubComment(
    val author: GithubAuthor,
    val body: String,
    val url: String?,
    val createdAt: Long,
)

@Serializable
internal enum class GithubAuthorKind {
    @SerialName("human")
    Human,

    @SerialName("bot")
    Bot,
}

@Serializable
internal data class GithubAuthor(
    val login: String,
    val kind: ServerValue<GithubAuthorKind>,
)

@Serializable
internal class GithubLog(
    /** Null for one that is too long to read. */
    val log: String?,
    val truncated: Boolean,
)

@Serializable
internal class GithubMerge(
    val sha: String,
)

@Serializable
internal class GithubDiff(
    val headSha: String,
    val baseSha: String,
    val patch: String,
)
