package build.zeros.core.pulls

import build.zeros.core.OrderedSaves
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.auth.AccountKey
import build.zeros.core.known
import kotlinx.coroutines.CoroutineScope
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonPrimitive
import java.time.Clock

/** The ways to merge, in the order in which the Mac prefers them. */
@Serializable
public enum class MergeMethod(
    internal val wireName: String,
) {
    @SerialName("squash")
    Squash("squash"),

    @SerialName("rebase")
    Rebase("rebase"),

    @SerialName("merge")
    Commit("merge"),
}

/** What a person can do with a pull request that is ready to merge. */
public sealed interface MergeOffer {
    public data class Ways(
        /** What "Merge" does without a further word. */
        val usual: MergeMethod,
        val others: List<MergeMethod>,
        /** Goes back with the order to merge, so nothing else is merged than what the person looked at. */
        val revision: PullRequestRevision,
    ) : MergeOffer

    /** The person's GitHub account may not merge here. */
    public data object NoPermission : MergeOffer

    /** The repository allows no way to merge. */
    public data object NoMethod : MergeOffer
}

/** Exactly which pull request and commits a page showed, and to which GitHub account. */
public data class PullRequestRevision(
    val number: Int,
    val head: String,
    /** The branch that it is merged into. Two of them can be at the same commit. */
    val baseBranch: String,
    val base: String,
    val connection: String?,
    val contextRevision: String? = null,
    val headBranch: String? = null,
    val repositoryId: String? = null,
)

/** Why a pull request wasn't merged, or may not have been. */
public enum class MergeFailure {
    /** Something was pushed since the person looked at it. */
    Changed,

    /** The GitHub account or the workspace's branch is another one than before. */
    OtherConnection,

    /** GitHub turned it down, because of its checks, reviews, conflicts or the rules of the branch. */
    Blocked,

    NoPermission,

    /** The person has to connect GitHub again. */
    NoConnection,

    /** It didn't go through for another reason. */
    NotMerged,

    /** The answer was lost, and nobody could tell afterwards either. */
    Unknown,
}

internal fun mergeOffer(
    reply: GithubReply<GithubPull>,
    /** What the person chose last. */
    preferred: MergeMethod?,
): MergeOffer {
    val pull = reply.result
    if (pull.canMerge == false) return MergeOffer.NoPermission
    val allowed =
        MergeMethod.entries.filter { method ->
            pull.allowedMergeMethods?.any { it.known == method } != false
        }
    val usual = preferred?.takeIf { it in allowed } ?: allowed.firstOrNull() ?: return MergeOffer.NoMethod
    return MergeOffer.Ways(usual, allowed - usual, reply.revision)
}

internal val GithubReply<GithubPull>.revision: PullRequestRevision
    get() =
        PullRequestRevision(
            result.number,
            result.headSha,
            result.baseBranch,
            result.baseSha,
            connection,
            (authority["contextRevision"] as? JsonPrimitive)?.content,
            result.headBranch,
            (authority["repositoryId"] as? JsonPrimitive)?.content,
        )

/** The way to merge that the person took last. The next pull request offers it first where its repository allows it. */
internal class MergeChoice(
    private val account: AccountKey,
    private val saved: SavedReads,
    scope: CoroutineScope,
    clock: Clock,
) {
    private val saves = OrderedSaves(account, saved, scope, clock)
    private var isRestored = false

    var method: MergeMethod? = null
        private set

    suspend fun restore() {
        if (isRestored) return
        val copy = saved.read(account, SavedReadOwner.Account, NAME)?.value
        if (method == null) method = MergeMethod.entries.find { it.wireName == copy }
        isRestored = true
    }

    fun remember(next: MergeMethod) {
        method = next
        saves.save(SavedReadOwner.Account, NAME, next.wireName)
    }

    private companion object {
        const val NAME = "pulls.mergeMethod"
    }
}
