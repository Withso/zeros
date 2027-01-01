package build.zeros.core.changes

import build.zeros.core.ServerValue
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.text.Collator

/** What happened to a file. */
@Serializable
public enum class FileChange {
    @SerialName("added")
    Added,

    @SerialName("modified")
    Modified,

    @SerialName("deleted")
    Deleted,

    @SerialName("renamed")
    Renamed,

    /** New, and Git doesn't know it yet. */
    @SerialName("untracked")
    Untracked,

    /** A merge left both versions in it. */
    @SerialName("conflicted")
    Conflicted,
}

public data class ChangedFile(
    /** From the top of the repository, with `/`. */
    val path: String,
    val change: ServerValue<FileChange>,
    /** What it was called before, for a file that moved. */
    val oldPath: String? = null,
    /** Null while nobody counted its lines, or it has none. */
    val additions: Int? = null,
    val deletions: Int? = null,
    val tooLarge: Boolean = false,
) {
    public val name: String get() = path.substringAfterLast('/')

    /** Empty for a file at the top. */
    public val folder: String get() = path.substringBeforeLast('/', "")
}

/** Changed files of one folder that stand one below the other. */
public data class ChangedFolder(
    /** Empty for the top of the repository. */
    val path: String,
    val files: List<ChangedFile>,
)

/** Everything one comparison found, in the order of the Mac's list. */
public data class ChangedFiles(
    val files: List<ChangedFile>,
    /** A turn shows its total only when every file is accounted for. */
    private val requireAllCounts: Boolean = false,
) {
    val additions: Int? = total(files) { it.additions }
    val deletions: Int? = total(files) { it.deletions }

    /** Files in conflict stand above all others, so a folder can be here twice. */
    val folders: List<ChangedFolder> = folders(files)

    private fun folders(files: List<ChangedFile>): List<ChangedFolder> {
        // Where a file stands in another folder than the one above it.
        val starts = files.indices.filter { it == 0 || !files[it].isBeside(files[it - 1]) }
        return starts.zip(starts.drop(1) + files.size) { start, end ->
            ChangedFolder(files[start].folder, files.subList(start, end))
        }
    }

    private fun ChangedFile.isBeside(other: ChangedFile) = folder == other.folder && isInConflict == other.isInConflict

    private fun total(
        files: List<ChangedFile>,
        count: (ChangedFile) -> Int?,
    ): Int? = files.mapNotNull(count).takeIf { it.isNotEmpty() && (!requireAllCounts || it.size == files.size) }?.sum()
}

internal val ChangedFile.isInConflict: Boolean get() = change == ServerValue.Known(FileChange.Conflicted)

/** Conflicts first. Then folder by folder, with the folders in a folder before its own files, by name. */
internal fun List<ChangedFile>.inOrder(requireAllCounts: Boolean = false): ChangedFiles {
    val names = Collator.getInstance()
    val byPath =
        Comparator<List<String>> { a, b ->
            for (index in 0 until minOf(a.size, b.size)) {
                val aIsFile = index == a.lastIndex
                val bIsFile = index == b.lastIndex
                if (aIsFile != bIsFile) return@Comparator if (aIsFile) 1 else -1
                val order = names.compare(a[index], b[index])
                if (order != 0) return@Comparator order
            }
            a.size - b.size
        }
    val sorted =
        map { it.path.split('/') to it }.sortedWith(
            compareByDescending<Pair<List<String>, ChangedFile>> { it.second.isInConflict }.thenBy(byPath) { it.first },
        )
    // A path is what a file is known by.
    return ChangedFiles(sorted.map { it.second }.distinctBy { it.path }, requireAllCounts)
}
