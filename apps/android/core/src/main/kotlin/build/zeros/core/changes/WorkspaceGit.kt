package build.zeros.core.changes

import build.zeros.core.CloudFailure
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.known
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Base64
import kotlin.coroutines.CoroutineContext

/** What a workspace is compared with. */
public enum class Comparison {
    /** What the agent changed in one turn. */
    ThisTurn,

    /** Everything since the branch began. */
    WholeBranch,

    /** What isn't in a commit yet. */
    NotSaved,
}

/** What Git and the files of a workspace say, in the words of its computer. Every call throws [CloudFailure]. */
internal class WorkspaceGit(
    private val computer: WorkspaceComputer,
    private val workspaceId: String,
    /** Where long answers are read. */
    private val parsing: CoroutineContext,
) {
    /**
     * The files of one comparison, which can't be [Comparison.ThisTurn]. [onNames] gets them as soon as they are known,
     * because the lines of new files are counted one by one.
     */
    suspend fun files(
        comparison: Comparison,
        baseBranch: String,
        onNames: (ChangedFiles) -> Unit,
    ): ChangedFiles {
        val (status, diff) =
            coroutineScope {
                val status = async { status() }
                val diff =
                    async {
                        ask("git.diff", GitDiff.serializer()) {
                            compare(comparison, baseBranch)
                            // Names and numbers only. The lines of a file are read when someone opens it.
                            put("summaryLimit", 0)
                        }
                    }
                status.await() to diff.await()
            }
        if (diff.files == null && !diff.hunks.isNullOrEmpty()) throw CloudFailure(CloudFailure.Reason.Unreadable)
        val tracked = withContext(parsing) { tracked(diff.files.orEmpty(), status) }
        if (status.untracked.isNotEmpty()) {
            onNames(withContext(parsing) { (tracked + status.untracked.map(::untracked)).inOrder() })
        }
        val untracked = counted(status.untracked)
        return withContext(parsing) { (tracked + untracked).inOrder() }
    }

    /** A conflict is in the comparison as well, and stands in the list only once. */
    private fun tracked(
        files: List<WireFile>,
        status: GitStatus,
    ): List<ChangedFile> {
        val conflicts = status.conflicted.mapTo(HashSet()) { it.path }
        val moved = (status.unstaged + status.staged).associate { it.path to it.oldPath }
        return status.conflicted.map { it.changedFile() } +
            files.filter { it.path !in conflicts }.map {
                val file = it.changedFile()
                file.copy(oldPath = file.oldPath ?: moved[file.path])
            }
    }

    /** No comparison of Git knows new files. Their lines are counted here, but only of the ones nearest to the top. */
    private suspend fun counted(paths: List<String>): List<ChangedFile> =
        coroutineScope {
            val counts = paths.sortedBy { path -> path.count { it == '/' } }.take(MAX_COUNTED).toSet()
            val turns = Semaphore(MAX_READS)
            paths
                .map { path ->
                    async {
                        val file = untracked(path)
                        if (path !in counts) return@async file
                        val reply =
                            try {
                                turns.withPermit { read(path) }
                            } catch (_: CloudFailure) {
                                // The file is there all the same, only its number is missing.
                                return@async file
                            }
                        if (reply.isGone) return@async null
                        val text = reply.text ?: return@async file
                        file.copy(additions = lines(text), deletions = 0)
                    }
                }.awaitAll()
                .filterNotNull()
        }

    private fun untracked(path: String) = ChangedFile(path, ServerValue.Known(FileChange.Untracked))

    private fun lines(text: String): Int =
        if (text.isEmpty() ||
            text == "\n"
        ) {
            0
        } else {
            text.removeSuffix("\n").count { it == '\n' } + 1
        }

    /** What changed in [file]. */
    suspend fun content(
        file: ChangedFile,
        comparison: Comparison,
        baseBranch: String,
        turn: TurnChanges?,
    ): FileContent {
        if (turn == null && file.change.known == FileChange.Untracked) return newFile(file.path)
        val patch =
            try {
                if (comparison == Comparison.ThisTurn) {
                    ask("turns.diff", GitDiff.serializer()) {
                        put("chatId", turn?.chatId)
                        put("turnId", turn?.turnId)
                        put("path", file.path)
                    }
                } else {
                    ask("git.diff", GitDiff.serializer()) {
                        compare(comparison, baseBranch)
                        put("filePath", file.path)
                        // Without the old name, a file that moved looks new.
                        if (file.oldPath != null) put("oldFilePath", file.oldPath)
                        put("rawPatch", true)
                        // Else the same lines come once more in parts, and a large patch no longer fits in an answer.
                        put("patchOnly", true)
                    }
                }
            } catch (failure: CloudFailure) {
                if (failure.code == TOO_LARGE) return FileContent.TooLarge(bytes = null)
                throw failure
            }
        return withContext(parsing) { patchContent(patch.patch.orEmpty()) }
            ?: FileContent.SameText(file.oldPath?.takeIf { it != file.path })
    }

    /** Every line of it, because no comparison of Git knows it. */
    private suspend fun newFile(path: String): FileContent {
        val reply =
            try {
                read(path)
            } catch (failure: CloudFailure) {
                if (failure.code == TOO_LARGE) return FileContent.TooLarge(bytes = null)
                throw failure
            }
        return withContext(parsing) {
            val text = reply.text
            when {
                text != null -> wholeFile(text)
                reply.isGone -> FileContent.Gone
                reply.kind == "error" -> FileContent.Refused
                reply.kind == "too-large" -> FileContent.TooLarge(reply.bytes)
                else -> FileContent.Binary
            }
        }
    }

    /** A squash can leave the old diff. A new commit must descend from the merged head and differ from the target. */
    suspend fun hasWorkAfter(
        head: String?,
        baseBranch: String,
    ): Boolean {
        if (counts().uncommitted > 0) return true
        if (head.isNullOrBlank()) return false
        val diff =
            try {
                againstTarget("origin/$baseBranch")
            } catch (failure: CloudFailure) {
                if (failure.code != "GIT_COMMAND_FAILED") throw failure
                againstTarget(baseBranch)
            }
        if (diff.files.isNullOrEmpty() && diff.hunks.isNullOrEmpty()) return false
        val last =
            ask("git.log", Log.serializer()) {
                put("base", head)
                put("limit", 1)
            }.commits.firstOrNull() ?: return false
        if (head in last.parents) return true
        val tip = last.sha?.takeIf { it != head } ?: return false
        // tip..merged is empty exactly when the tip contains the merged commit, however far back it is.
        return ask("git.log", Log.serializer()) {
            put("ref", head)
            put("base", tip)
            put("limit", 1)
        }.commits.isEmpty()
    }

    /** The ordinary changes base can still include all the published work after a squash. */
    suspend fun newWorkFiles(head: String): Pair<Comparison, ChangedFiles>? {
        val tip = ask("git.log", Log.serializer()) { put("limit", 1) }.commits.firstOrNull()?.sha ?: return null
        if (tip == head) return Comparison.NotSaved to files(Comparison.NotSaved, head) {}
        // Only compare against the published head if it belongs to this history.
        val missing =
            ask("git.log", Log.serializer()) {
                put("ref", head)
                put("base", tip)
                put("limit", 1)
            }
        if (missing.commits.isNotEmpty()) return null
        return Comparison.WholeBranch to files(Comparison.WholeBranch, head) {}
    }

    private suspend fun againstTarget(target: String): GitDiff =
        ask("git.diff", GitDiff.serializer()) {
            put("mode", "range")
            put("base", target)
            put("head", "HEAD")
            put("summaryLimit", 0)
        }

    @Serializable
    private class Log(
        val commits: List<Commit>,
    )

    @Serializable
    private class Commit(
        val parents: List<String>,
        val sha: String? = null,
    )

    suspend fun hasChanges(): Boolean = ask("git.hasChanges", GitHasChanges.serializer()) {}.hasChanges

    suspend fun status(forFirstPush: Boolean = false): GitStatus =
        ask("git.status", GitStatus.serializer()) {
            // Only a pull request needs to know what is on GitHub.
            if (forFirstPush) put("includeFirstPush", true) else put("includeTracking", false)
        }

    suspend fun counts(): GitCounts = ask("git.changeCounts", GitCounts.serializer()) {}

    private suspend fun read(path: String): FileReply =
        ask("file.read", FileReply.serializer()) {
            put("path", path)
            // Then a picture, which has no lines, only says how large it is. A drawing is written as text and is needed.
            if (!path.endsWith(".svg", ignoreCase = true)) put("streamMedia", true)
        }

    private fun JsonObjectBuilder.compare(
        comparison: Comparison,
        baseBranch: String,
    ) {
        if (comparison == Comparison.WholeBranch) {
            put("mode", "worktree-vs-base")
            put("base", baseBranch)
        } else {
            put("mode", "worktree-vs-head")
        }
    }

    private suspend fun <T> ask(
        name: String,
        reply: DeserializationStrategy<T>,
        fields: JsonObjectBuilder.() -> Unit,
    ): T {
        val answer =
            computer.ask(
                name,
                buildJsonObject {
                    put("workspaceId", workspaceId)
                    fields()
                },
            )
        return try {
            withContext(parsing) { WireJson.decodeFromJsonElement(reply, answer) }
        } catch (_: IllegalArgumentException) {
            throw CloudFailure(CloudFailure.Reason.Unreadable)
        }
    }

    private companion object {
        /** As many as the Mac counts. */
        const val MAX_COUNTED = 32
        const val MAX_READS = 4
    }
}

@Serializable
internal class WireFile(
    val path: String,
    val oldPath: String?,
    val status: ServerValue<FileChange>,
    val additions: Int?,
    val deletions: Int?,
    val binary: Boolean?,
    val tooLarge: Boolean? = null,
) {
    fun changedFile(inTurn: Boolean = false): ChangedFile {
        // Turn summaries can lose the binary flag, leaving a pair of placeholder zeros.
        val unknown =
            tooLarge == true || binary == true || (inTurn && binary == null && additions == 0 && deletions == 0)
        return ChangedFile(
            path = path,
            change = status,
            oldPath = oldPath,
            additions = additions.takeUnless { unknown },
            deletions = deletions.takeUnless { unknown },
            tooLarge = tooLarge == true,
        )
    }
}

@Serializable
internal class GitStatus(
    val staged: List<WireFile>,
    val unstaged: List<WireFile>,
    val untracked: List<String>,
    val conflicted: List<WireFile>,
    /** A `merge`, `rebase`, `cherry-pick` or `revert` that isn't finished. */
    val conflictState: String?,
    val upstream: String?,
    /** The repository is empty, and its first commit goes to this branch. */
    val firstPush: FirstPush?,
    val firstPushRequired: Boolean?,
    val firstPushProbeUnavailable: Boolean?,
) {
    @Serializable
    class FirstPush(
        val branch: String?,
    )
}

@Serializable
internal class GitCounts(
    val uncommitted: Int,
)

@Serializable
private class GitHasChanges(
    val hasChanges: Boolean,
)

@Serializable
private class GitDiff(
    val files: List<WireFile>?,
    val hunks: JsonArray?,
    val patch: String?,
)

@Serializable
private class FileReply(
    val kind: String,
    val bytes: Long?,
    val content: String?,
    val dataUrl: String?,
    val error: String?,
) {
    val isGone: Boolean get() = kind == "error" && error == "file no longer exists on disk"

    /** A drawing is sent as a picture, but it is written as text. */
    val text: String?
        get() =
            when {
                kind == "text" -> {
                    content
                }

                dataUrl?.startsWith(DRAWING) == true -> {
                    try {
                        Base64.getDecoder().decode(dataUrl.removePrefix(DRAWING)).decodeToString()
                    } catch (_: IllegalArgumentException) {
                        null
                    }
                }

                else -> {
                    null
                }
            }
}

private const val DRAWING = "data:image/svg+xml;base64,"
