package build.zeros.core.asks

import kotlinx.serialization.json.JsonObject

/** What an agent wants to do to one file. */
public data class FileChange(
    val path: String,
    val kind: Kind,
    /** Null where nobody sent them. */
    val lines: List<Line>?,
    /** Where the file was before, when it moves. */
    val movedFrom: String? = null,
    /** More changes than [lines] show: the same edit everywhere in the file, or a cell whose old text wasn't sent. */
    val isPartly: Boolean = false,
) {
    /** Null where it can't be told. */
    public val added: Int? = count(Line.Kind.Added)
    public val removed: Int? = count(Line.Kind.Removed)

    private fun count(kind: Line.Kind): Int? = lines?.takeUnless { isPartly }?.count { it.kind == kind }

    public enum class Kind {
        Edit,

        /** All of the file is new. Whether there was one before isn't said. */
        Write,
        Add,
        Delete,
        Unknown,
    }

    public data class Line(
        val kind: Kind,
        val text: String,
        /** Its number in the file before for a removed one, and after for any other, where the agent said it. */
        val number: Int? = null,
    ) {
        public enum class Kind {
            Same,
            Added,
            Removed,

            /** Lines between two places are left out here. */
            Gap,
        }
    }

    internal companion object {
        /** From what one of Claude's tools for files is called with. */
        fun ofClaude(input: JsonObject): FileChange? {
            val path = input.words("file_path") ?: input.words("notebook_path") ?: return null
            val content = input.text("content")
            val cell = input.text("new_source")
            val edits = input.children("edits").ifEmpty { listOf(input) }
            val pairs =
                edits.mapNotNull { edit ->
                    val before = edit.text("old_string") ?: return@mapNotNull null
                    lines(before, edit.text("new_string") ?: return@mapNotNull null)
                }
            return when {
                pairs.isNotEmpty() -> {
                    val lines = pairs.reduce { all, next -> all + Line(Line.Kind.Gap, "") + next }
                    FileChange(path, Kind.Edit, lines, isPartly = edits.any { it.flag("replace_all") == true })
                }

                content != null -> {
                    FileChange(path, Kind.Write, numbered(content, Line.Kind.Added))
                }

                cell != null && input.text("edit_mode") != "delete" -> {
                    val lines = split(cell).map { Line(Line.Kind.Added, it) }
                    FileChange(path, Kind.Edit, lines, isPartly = input.text("edit_mode") != "insert")
                }

                else -> {
                    FileChange(path, Kind.Edit, lines = null)
                }
            }
        }

        /** From the `changes` of a Codex patch. */
        fun ofCodex(change: JsonObject): FileChange? {
            val from = change.words("path") ?: return null
            val to = change.child("kind")?.words("move_path")
            val diff = change.text("diff")?.takeIf { it.isNotEmpty() }
            val kind =
                when (change.child("kind")?.text("type")) {
                    "add" -> Kind.Add
                    "delete" -> Kind.Delete
                    "update" -> Kind.Edit
                    else -> Kind.Unknown
                }
            val lines =
                when (kind) {
                    Kind.Add -> diff?.let { numbered(it, Line.Kind.Added) }
                    Kind.Delete -> diff?.let { numbered(it, Line.Kind.Removed) }
                    else -> diff?.let(::patch)
                }
            return FileChange(to ?: from, kind, lines, movedFrom = from.takeIf { to != null })
        }

        private fun numbered(
            text: String,
            kind: Line.Kind,
        ): List<Line> = split(text).mapIndexed { index, line -> Line(kind, line, index + 1) }

        private fun split(text: String): List<String> =
            text.lines().let { if (it.last().isEmpty()) it.dropLast(1) else it }

        private val HUNK = Regex("""@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@.*""")

        /** The lines of a patch for one file. Null if it isn't one. */
        fun patch(text: String): List<Line>? {
            val lines = mutableListOf<Line>()
            var before: Int? = null
            var after: Int? = null
            // How many lines the place still has. A removed line can look like the head of a file.
            var beforeLeft = 0
            var afterLeft = 0
            var isInside = false
            for (line in split(text)) {
                if (line.startsWith("@@")) {
                    val numbers = HUNK.matchEntire(line)?.groupValues
                    before = numbers?.get(1)?.toIntOrNull()
                    after = numbers?.get(3)?.toIntOrNull()
                    beforeLeft = numbers?.get(2)?.let { it.toIntOrNull() ?: 1 } ?: 0
                    afterLeft = numbers?.get(4)?.let { it.toIntOrNull() ?: 1 } ?: 0
                    if (isInside) lines += Line(Line.Kind.Gap, "")
                    isInside = true
                    continue
                }
                val isDone = before != null && beforeLeft <= 0 && afterLeft <= 0
                if (!isInside || isDone || line.startsWith("\\")) continue
                val words = line.drop(1)
                when (line.firstOrNull()) {
                    '+' -> {
                        lines += Line(Line.Kind.Added, words, after)
                        after = after?.inc()
                        afterLeft--
                    }

                    '-' -> {
                        lines += Line(Line.Kind.Removed, words, before)
                        before = before?.inc()
                        beforeLeft--
                    }

                    else -> {
                        lines += Line(Line.Kind.Same, words, after)
                        before = before?.inc()
                        after = after?.inc()
                        beforeLeft--
                        afterLeft--
                    }
                }
            }
            return lines.takeIf { isInside }
        }

        /** What makes [after] out of [before]. */
        fun lines(
            before: String,
            after: String,
        ): List<Line> {
            val old = split(before)
            val new = split(after)
            val start = old.zip(new).takeWhile { (one, other) -> one == other }.size
            val longestEnd = minOf(old.size, new.size) - start
            val end = (0 until longestEnd).takeWhile { old[old.lastIndex - it] == new[new.lastIndex - it] }.size
            return old.take(start).map { Line(Line.Kind.Same, it) } +
                middle(old.subList(start, old.size - end), new.subList(start, new.size - end)) +
                old.takeLast(end).map { Line(Line.Kind.Same, it) }
        }

        /** Keeps the most lines that both have, unless that takes too much work for a phone. */
        private fun middle(
            old: List<String>,
            new: List<String>,
        ): List<Line> {
            if (old.size.toLong() * new.size > MOST_WORK) {
                return old.map { Line(Line.Kind.Removed, it) } + new.map { Line(Line.Kind.Added, it) }
            }
            val common = Array(old.size + 1) { IntArray(new.size + 1) }
            for (i in old.indices.reversed()) {
                for (j in new.indices.reversed()) {
                    common[i][j] =
                        if (old[i] == new[j]) common[i + 1][j + 1] + 1 else maxOf(common[i + 1][j], common[i][j + 1])
                }
            }
            val lines = mutableListOf<Line>()
            var i = 0
            var j = 0
            while (i < old.size || j < new.size) {
                when {
                    i < old.size && j < new.size && old[i] == new[j] -> {
                        lines += Line(Line.Kind.Same, old[i++])
                        j++
                    }

                    j == new.size || (i < old.size && common[i + 1][j] >= common[i][j + 1]) -> {
                        lines += Line(Line.Kind.Removed, old[i++])
                    }

                    else -> {
                        lines += Line(Line.Kind.Added, new[j++])
                    }
                }
            }
            return lines
        }

        private const val MOST_WORK = 250_000L
    }
}
