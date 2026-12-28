package build.zeros.core.pulls

import build.zeros.core.CloudFailure
import build.zeros.core.WireJson
import build.zeros.core.changes.Wakefulness
import build.zeros.core.changes.WorkspaceComputer
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

public data class ConflictFiles(
    val paths: List<String>,
    val truncated: Boolean = false,
)

/** What the computer of a workspace has that its pull request hasn't, or the other way round. */
public enum class BranchGap {
    /** A merge, a rebase or the like isn't finished. */
    Conflicts,
    Uncommitted,

    /** Both sides have commits that the other one doesn't have. */
    Diverged,
    Ahead,
    Behind,
}

/** The branch of a pull request as the computer of its workspace has it. */
internal class LocalBranch(
    private val workspaceId: String,
    private val computer: WorkspaceComputer,
    private val wakefulness: StateFlow<Wakefulness>,
    /** Comes whenever its files or commits can be other ones than before. */
    private val news: Flow<Unit>,
) {
    private val turn = Mutex()

    /** Null where there is none, and while nobody can tell. */
    var gap: BranchGap? = null
        private set

    /** Asks the computer, which never takes long: a page waits for it. */
    suspend fun read() {
        turn.withLock {
            if (isAwake) {
                try {
                    withTimeoutOrNull(PATIENCE) { gap = ask() }
                } catch (_: CloudFailure) {
                    // Without an answer it is taken for what it was, as on the Mac.
                }
            }
            if (!isAwake) gap = null
        }
    }

    /** Reads it again after all news, until it is cancelled. */
    suspend fun follow(onRead: () -> Unit) {
        merge(wakefulness.drop(1), news).conflate().collect {
            // Several changes in a row are read once.
            delay(PAUSE)
            read()
            onRead()
        }
    }

    private val isAwake: Boolean get() = wakefulness.value == Wakefulness.Awake

    suspend fun conflicts(revision: PullRequestRevision): ConflictFiles? {
        if (!isAwake) return null
        val result =
            computer.ask(
                "git.mergePreview",
                buildJsonObject {
                    put("workspaceId", workspaceId)
                    put("baseSha", revision.base)
                    put("headSha", revision.head)
                },
            )
        val preview =
            try {
                WireJson.decodeFromJsonElement(Preview.serializer(), result)
            } catch (_: IllegalArgumentException) {
                return null
            }
        return preview.files
            ?.takeIf {
                preview.state == "conflicts" && preview.baseSha == revision.base && preview.headSha == revision.head
            }?.let { ConflictFiles(it, preview.truncated) }
    }

    @Serializable
    private class Preview(
        val state: String,
        val baseSha: String?,
        val headSha: String?,
        val files: List<String>?,
        val truncated: Boolean = false,
    )

    private suspend fun ask(): BranchGap? =
        coroutineScope {
            val status = async { ask("git.status", Status.serializer()) }
            // The lists of the status name a file that was added and is gone again, and nothing of it is left to commit.
            val counts = async { ask("git.changeCounts", Counts.serializer()) }
            gap(status.await(), counts.await())
        }

    /** The first one that fits, in the order of the Mac. */
    private fun gap(
        status: Status,
        counts: Counts,
    ): BranchGap? {
        val isAhead = (status.ahead ?: 0) > 0
        val isBehind = (status.behind ?: 0) > 0
        return when {
            status.conflicted.isNotEmpty() || status.conflictState != null -> BranchGap.Conflicts
            counts.uncommitted > 0 -> BranchGap.Uncommitted
            isAhead && isBehind -> BranchGap.Diverged
            isAhead -> BranchGap.Ahead
            isBehind -> BranchGap.Behind
            else -> null
        }
    }

    private suspend fun <T> ask(
        name: String,
        reply: DeserializationStrategy<T>,
    ): T {
        val answer = computer.ask(name, buildJsonObject { put("workspaceId", workspaceId) })
        return try {
            WireJson.decodeFromJsonElement(reply, answer)
        } catch (_: IllegalArgumentException) {
            throw CloudFailure(CloudFailure.Reason.Unreadable)
        }
    }

    @Serializable
    private class Status(
        val conflicted: JsonArray,
        /** A `merge`, `rebase`, `cherry-pick` or `revert` that isn't finished. */
        val conflictState: String?,
        /** Null where the branch was never pushed. */
        val ahead: Int?,
        val behind: Int?,
    )

    @Serializable
    private class Counts(
        val uncommitted: Int,
    )

    private companion object {
        val PATIENCE: Duration = 10.seconds
        val PAUSE: Duration = 500.milliseconds
    }
}
