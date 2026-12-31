package build.zeros.core.changes

import build.zeros.core.ServerValue
import java.io.ByteArrayOutputStream

/** A snapshot of the published diff, independent of the workspace's uncommitted files. */
public class ReviewFiles internal constructor(
    public val files: ChangedFiles,
    private val patches: Map<String, String>,
) {
    public fun open(path: String): OpenFile? {
        val all = files.files
        val index = all.indexOfFirst { it.path == path }
        val file = all.getOrNull(index) ?: return null
        return OpenFile(
            file,
            index + 1,
            all.size,
            all.getOrNull(index - 1),
            all.getOrNull(index + 1),
            patchContent(patches.getValue(path)) ?: FileContent.SameText(file.oldPath),
        )
    }
}

internal fun reviewFiles(patch: String): ReviewFiles? {
    val starts = HEADER.findAll(patch).map { it.range.first }.toList()
    if (starts.isEmpty() && patch.isNotBlank()) return null
    val patches = mutableMapOf<String, String>()
    val files =
        starts.mapIndexed { index, start ->
            val part = patch.substring(start, starts.getOrNull(index + 1) ?: patch.length)
            val header = part.substringBefore("\n@@ ").lines()

            fun field(prefix: String) =
                header.firstOrNull { it.startsWith(prefix) }?.removePrefix(prefix)?.trimEnd('\t')
            val change =
                when {
                    field("new file mode ") != null -> FileChange.Added
                    field("deleted file mode ") != null -> FileChange.Deleted
                    field("rename to ") != null -> FileChange.Renamed
                    else -> FileChange.Modified
                }
            val name =
                field("rename to ")?.gitPath()
                    ?: field("+++ ")?.gitPath()?.removePrefix("b/")?.takeUnless { it == "/dev/null" }
                    ?: field("--- ")?.gitPath()?.removePrefix("a/")?.takeUnless { it == "/dev/null" }
                    ?: header.first().substringAfter(" b/", "")
            if (name.isEmpty() || patches.put(name, part) != null) return null
            val rows = part.lineSequence().dropWhile { !it.startsWith("@@ ") }
            val binary = header.any { it.startsWith("Binary files ") || it.startsWith("GIT binary patch") }
            ChangedFile(
                name,
                ServerValue.Known(change),
                field("rename from ")?.gitPath(),
                if (binary) null else rows.count { it.startsWith('+') },
                if (binary) null else rows.count { it.startsWith('-') },
            )
        }
    return ReviewFiles(files.inOrder(), patches)
}

private val HEADER = Regex("^diff --git ", RegexOption.MULTILINE)

/** Git quotes control characters and emits non-ASCII bytes as octal escapes. */
private fun String.gitPath(): String {
    if (!startsWith('"') || !endsWith('"')) return this
    val bytes = ByteArrayOutputStream()
    val path = substring(1, lastIndex)
    var from = 0
    for (match in ESCAPE.findAll(path)) {
        bytes.write(path.substring(from, match.range.first).encodeToByteArray())
        val word = match.value.drop(1)
        val value =
            when (word) {
                "n" -> '\n'.code
                "t" -> '\t'.code
                "r" -> '\r'.code
                "a" -> 7
                "b" -> 8
                "v" -> 11
                "f" -> 12
                else -> word.toIntOrNull(8) ?: word.first().code
            }
        bytes.write(value)
        from = match.range.last + 1
    }
    bytes.write(path.substring(from).encodeToByteArray())
    return bytes.toByteArray().decodeToString()
}

private val ESCAPE = Regex("""\\(?:[0-7]{3}|.)""")
