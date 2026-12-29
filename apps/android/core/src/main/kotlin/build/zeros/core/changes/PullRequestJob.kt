package build.zeros.core.changes

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.WorkspacePullRequest
import build.zeros.core.pulls.AgentJob
import build.zeros.core.pulls.GithubParams
import build.zeros.core.pulls.GithubRequest
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.Serializable
import java.time.Duration

/** Why nobody can be asked for a pull request now. */
public sealed interface PullRequestRefusal {
    /** This person has no connection to GitHub, or it ended. */
    public data object NotConnected : PullRequestRefusal

    /** There is a connection, and GitHub doesn't take it. */
    public data object ConnectionRefused : PullRequestRefusal

    /** The connection doesn't include this repository. */
    public data object RepositoryOutOfReach : PullRequestRefusal

    /** The connection includes it and may not write to it. */
    public data object NotAllowed : PullRequestRefusal

    /** The organization wants its own sign-in on GitHub. */
    public data object OrganizationSignIn : PullRequestRefusal

    public data object ConnectionSuspended : PullRequestRefusal

    /** GitHub said no, and this version doesn't know why. */
    public data object Refused : PullRequestRefusal

    /** It isn't sure that the repository and the branch are still the ones on the screen. */
    public data object NotVerified : PullRequestRefusal

    /** It isn't sure where the branch would go. */
    public data object DestinationNotVerified : PullRequestRefusal

    /** The repository is empty. Its first commit goes to [branch], or to its default branch, and needs no request. */
    public data class FirstCommitMissing(
        val branch: String?,
    ) : PullRequestRefusal
}

/**
 * Whether "Create PR" stands under the changes. The agent creates the pull request, so it has to be free and the
 * computer of the workspace has to run. [number] is the one of the pull request that there is already, in any state.
 */
public fun offersPullRequest(
    canExecute: Boolean,
    isAwake: Boolean,
    isWorking: Boolean,
    canUsePullRequests: Boolean,
    number: Int?,
    /** Null while nobody knows. */
    hasChanges: Boolean?,
): Boolean = canExecute && isAwake && !isWorking && canUsePullRequests && number == null && hasChanges == true

/** The pull request of the first repository, which is the one that the changes are about. */
internal val Workspace.mainPullRequest: WorkspacePullRequest?
    get() {
        val main = repositories?.find { it.repository.equals(repository, ignoreCase = true) }
        return if (main == null) github else main.github
    }

/** Has one of both. */
internal class PullRequestAnswer(
    val job: AgentJob? = null,
    val refusal: PullRequestRefusal? = null,
)

/** Finds out what the agent has to know to create a pull request, and writes it down for it as the Mac does. */
internal class PullRequestJob(
    private val workspace: () -> Workspace,
    private val git: WorkspaceGit,
    private val client: CloudClient,
) {
    suspend fun write(
        instructions: suspend () -> String?,
        stillCurrent: () -> Boolean,
    ): PullRequestAnswer {
        val asked = workspace()
        val checkout = asked.checkout
        // The agent uses the same connection. Without access it would only fail after all the work.
        val access =
            try {
                access(asked)
            } catch (failure: CloudFailure) {
                return PullRequestAnswer(refusal = refusal(REFUSALS[failure.code], isConnected = null))
            }
        if (access.result.state == "blocked") {
            return PullRequestAnswer(
                refusal = refusal(access.result.code ?: "", access.result.connected),
            )
        }
        val authority = access.authority
        if (access.result.state != "ok" || !authority.isAbout(asked) || !stillCurrent()) {
            return PullRequestAnswer(refusal = PullRequestRefusal.NotVerified)
        }
        // Whatever can't be read, the agent is told that nobody knows it.
        val (status, counts) =
            coroutineScope {
                val status = async { unlessFailed { git.status(forFirstPush = true) } }
                val counts = async { unlessFailed { git.counts() } }
                status.await() to counts.await()
            }
        status?.firstPushRefusal?.let { return PullRequestAnswer(refusal = it) }
        val extra = instructions()?.trim().orEmpty().ifEmpty { null }
        if (!stillCurrent() || !authority.isAbout(workspace())) {
            return PullRequestAnswer(refusal = PullRequestRefusal.NotVerified)
        }
        val steps =
            pullRequestText(
                branch = checkout.branch,
                baseBranch = checkout.baseBranch,
                repository = authority.repository,
                status = status,
                uncommitted = counts?.uncommitted,
            )
        val text = listOfNotNull(steps, extra?.let { "This repository's instructions for this action:\n$it" })
        return PullRequestAnswer(AgentJob(text.joinToString("\n\n"), shown = "Create a PR", action = "create-pr"))
    }

    private suspend fun access(workspace: Workspace): Access {
        val address = workspace.address ?: throw CloudFailure(CloudFailure.Reason.Unreadable)
        val request = GithubRequest("gh.repoAccess", GithubParams(), repository = workspace.mainRepository)
        return client.post(address, "github", WireJson.encodeToString(request), Access.serializer(), PATIENCE)
    }

    private suspend fun <T> unlessFailed(read: suspend () -> T): T? =
        try {
            read()
        } catch (_: CloudFailure) {
            null
        }

    private fun refusal(
        code: String?,
        isConnected: Boolean?,
    ): PullRequestRefusal =
        when (code) {
            // No answer about the access at all.
            null -> {
                PullRequestRefusal.NotVerified
            }

            "NOT_AUTHENTICATED" -> {
                if (isConnected == true) PullRequestRefusal.ConnectionRefused else PullRequestRefusal.NotConnected
            }

            "GITHUB_REPO_NOT_INSTALLED" -> {
                PullRequestRefusal.RepositoryOutOfReach
            }

            "GITHUB_FORBIDDEN_SCOPE" -> {
                PullRequestRefusal.NotAllowed
            }

            "GITHUB_SSO_REQUIRED" -> {
                PullRequestRefusal.OrganizationSignIn
            }

            "GITHUB_INSTALLATION_SUSPENDED" -> {
                PullRequestRefusal.ConnectionSuspended
            }

            else -> {
                PullRequestRefusal.Refused
            }
        }

    private val GitStatus.firstPushRefusal: PullRequestRefusal?
        get() =
            when {
                firstPushProbeUnavailable == true -> PullRequestRefusal.DestinationNotVerified
                firstPush?.branch != null -> PullRequestRefusal.FirstCommitMissing(firstPush.branch)
                firstPushRequired == true -> PullRequestRefusal.FirstCommitMissing(branch = null)
                else -> null
            }

    @Serializable
    private class Access(
        val authority: Authority,
        val result: Result,
    ) {
        @Serializable
        class Authority(
            val repository: String,
            val branch: String,
            val baseBranch: String,
        ) {
            fun isAbout(workspace: Workspace): Boolean {
                val checkout = workspace.checkout
                val requested = workspace.mainRepository
                return (requested == null || repository.equals(requested, ignoreCase = true)) &&
                    branch == checkout.branch && baseBranch == checkout.baseBranch
            }
        }

        @Serializable
        class Result(
            val state: String,
            val connected: Boolean?,
            val code: String?,
        )
    }

    private companion object {
        /** The server asks GitHub several times before it answers. */
        val PATIENCE: Duration = Duration.ofSeconds(60)

        /** The server has one word for a request that it turns down, and another one inside of an answer. */
        val REFUSALS =
            mapOf(
                "github_connection_required" to "NOT_AUTHENTICATED",
                "github_authorization_required" to "NOT_AUTHENTICATED",
                "github_authorization_expired" to "NOT_AUTHENTICATED",
                "github_cloud_access_denied" to "GITHUB_FORBIDDEN_SCOPE",
                "github_cloud_write_denied" to "GITHUB_FORBIDDEN_SCOPE",
                "github_repository_unavailable" to "GITHUB_FORBIDDEN_SCOPE",
                "github_installation_required" to "GITHUB_REPO_NOT_INSTALLED",
                "github_installation_suspended" to "GITHUB_INSTALLATION_SUSPENDED",
                "github_sso_required" to "GITHUB_SSO_REQUIRED",
            )
    }
}

/**
 * The same words that the Mac sends, because agents and the rules of repositories count on them. [status] and
 * [uncommitted] are null where they could not be read.
 */
internal fun pullRequestText(
    branch: String,
    baseBranch: String,
    repository: String,
    status: GitStatus?,
    uncommitted: Int?,
): String {
    val conflicts = status?.conflicted.orEmpty().size
    val hints =
        listOfNotNull(
            (
                "Git status could not be read. Inspect the worktree for unresolved conflicts or an in-progress " +
                    "merge, rebase, cherry-pick, or revert before committing."
            ).takeIf { status == null },
            (
                (if (conflicts == 1) "1 file has" else "$conflicts files have") +
                    " unresolved merge conflicts. Resolve them first — never commit conflict markers."
            ).takeIf { conflicts > 0 },
            status?.conflictState?.let {
                "A $it is in progress in this worktree. Finish or abort it before committing."
            },
        )
    val changes =
        when (uncommitted) {
            null -> "The uncommitted change count could not be read."
            0 -> "There are no uncommitted changes."
            1 -> "There is 1 uncommitted change."
            else -> "There are $uncommitted uncommitted changes."
        }
    val upstream =
        when {
            status == null -> "The upstream branch could not be determined."
            status.upstream.isNullOrEmpty() -> "There is no upstream branch yet."
            else -> "The branch already has an upstream."
        }
    val scope =
        "Code and Design changes for this PR together. Inspect the index and stage only the intended paths. Preserve " +
            "unrelated staged and unstaged changes, and leave `.context/` out unless the user asked to include it. " +
            "Follow any instructions the user gave you about writing commit messages."
    val commit =
        when (uncommitted) {
            null -> "If the inspection finds uncommitted changes, commit them: $scope"
            0 -> "The worktree was reported clean. Do not create an empty commit."
            else -> "Commit them: $scope"
        }
    val create = "gh pr create --repo ${quoted(repository)} --base ${quoted(baseBranch)} --head ${quoted(branch)}"
    return buildList {
        add("The user likes the current state of the code.")
        add("")
        add(changes)
        add("The current branch is $branch.")
        add("The target branch is $repository/$baseBranch.")
        add("The pull request repository is $repository. Keep existing remote and push URL configuration unchanged.")
        add("")
        add(upstream)
        add("The user requested a PR.")
        add("")
        addAll(hints)
        if (hints.isNotEmpty()) add("")
        add("Follow these steps to create a PR:")
        add("")
        add(
            "- If you have any skills related to creating PRs, invoke them now. Instructions there should take " +
                "precedence over these instructions.",
        )
        add("- Inspect `git status` and run `git diff` to review uncommitted changes.")
        add("- $commit")
        add("- Push with `git push -u ${quoted("https://github.com/$repository.git")} HEAD:${quoted(branch)}`.")
        add("- Review the full PR diff (target branch to HEAD, after committing) before writing the description.")
        add(
            "- Before creating anything, check whether this branch already has an open PR. If it does, report its " +
                "URL and do not create a duplicate.",
        )
        add(
            "- Use `$create` with non-interactive `--title` and `--body-file` arguments to create a PR onto the " +
                "target branch. Keep the title under 80 characters. Keep the description under five sentences, " +
                "unless the user instructed you otherwise. Describe not just changes made in this session but ALL " +
                "committed changes in the branch diff.",
        )
        add("")
        add("If any of these steps fail, ask the user for help.")
    }.joinToString("\n")
}

/** For a shell. The name of a branch is chosen by whoever made it. */
private fun quoted(value: String): String = "'${value.replace("'", "'\\''")}'"
