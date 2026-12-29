package build.zeros.core.turns

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** What one call did to one file. */
internal class FileChange(
    val path: String?,
    val kind: Step.Kind,
    /** All of them, with the lines around. Empty if the agent didn't say what it changed. */
    lines: List<ChangedLine>,
    counted: Step.Result.Lines? = null,
    isCut: Boolean = false,
) {
    private val recorded = lines.countChanges()
    private val incomplete = counted != null && (counted.added > recorded.added || counted.removed > recorded.removed)
    val size: Step.Result.Lines? = if (lines.isEmpty() || incomplete) counted else recorded
    val box: Box.Change? =
        if (lines.isEmpty()) {
            null
        } else {
            Box.Change(path, lines.withLessAround().bounded(), lines, size ?: recorded, incomplete || isCut)
        }
}

internal fun List<ChangedLine>.countChanges(): Step.Result.Lines =
    Step.Result.Lines(
        added = count { it.kind == ChangedLine.Kind.Added },
        removed = count { it.kind == ChangedLine.Kind.Removed },
    )

/** One for each file. Each agent says it in its own way, and the first way with the real places in the file wins. */
internal fun Entry.Call.fileChanges(): List<FileChange> {
    val path = path()
    val written = input.firstString("content", "contents", "text", "fileText")
    val isWrite = written != null || title.startsWith("Writing ")
    val kind = if (isWrite) Step.Kind.Write else Step.Kind.Edit

    val isCut =
        rawOutput.fields?.get("truncated").flag == true || rawOutput.resultValue()?.get("truncated").flag == true

    fun change(lines: List<ChangedLine>) = listOf(FileChange(path, kind, lines, reportedSize(), isCut))

    val patch = rawOutput.fields?.patchLines()
    if (!patch.isNullOrEmpty()) return change(patch)

    val pairs = content.filter { it["type"].string == "diff" }
    if (pairs.isNotEmpty()) return pairs.map { it.toFileChange(kind) }

    val changes = input["changes"].elements.orEmpty().mapNotNull { it.fields?.toFileChange() }
    if (changes.isNotEmpty()) return changes

    val replaced = (listOf(input) + input["edits"].elements.orEmpty()).mapNotNull { it.fields?.replacedLines() }
    if (replaced.isNotEmpty()) return change(replaced.joined())
    if (written != null) return change(changedLines("", written, isWholeFile = true))

    val unified =
        input.firstString("unified_diff", "patch", "diff")?.let(::unifiedLines).orEmpty().ifEmpty {
            rawOutput
                .resultValue()
                ?.firstString("diffString", "diff", "unified_diff", "patch")
                ?.let(::unifiedLines)
                .orEmpty()
        }
    return change(unified)
}

/**
 * Several changes of one file (their calls have the same [Entry.Call.mergeKey]) as one step. It keeps the id of the
 * first one, so that its row stays when one more comes in.
 */
internal fun List<Step>.asOneChange(): Step {
    val last = last()
    val sizes = mapNotNull { it.result as? Step.Result.Lines }
    val changes = flatMap { it.boxes }.filterIsInstance<Box.Change>()
    val unshown = filter { step -> step.boxes.none { it is Box.Change } }.mapNotNull { it.result as? Step.Result.Lines }
    val change =
        changes.firstOrNull()?.let {
            val recorded = changes.map { it.recorded }.joined()
            it.copy(
                lines = changes.map { it.lines }.joined().bounded(),
                recorded = recorded,
                size = (changes.map { it.size } + unshown).total(),
                isCut = changes.any { it.isCut } || unshown.isNotEmpty(),
            )
        }
    return first().copy(
        state = last.state,
        endedAt = last.endedAt,
        result = sizes.takeIf { it.isNotEmpty() }?.total(),
        boxes = listOfNotNull(change) + last.boxes.filter { it !is Box.Change },
    )
}

private fun List<Step.Result.Lines>.total(): Step.Result.Lines =
    Step.Result.Lines(
        sumOf {
            it.added
        },
        sumOf { it.removed },
    )

/** The file that a call is about. */
internal fun Entry.Call.path(): String? = input.words("file_path", "path", "filePath", "target_file", "targetFile")

/** Where Cursor puts what a tool gave back. */
internal fun JsonElement?.resultValue(): JsonObject? =
    fields?.let { it["value"].fields ?: it["result"].fields?.get("value").fields }

/** Different places of a file, or changes one after the other, with a gap in between. */
internal fun List<List<ChangedLine>>.joined(): List<ChangedLine> =
    filter { it.isNotEmpty() }.reduceOrNull { all, next -> all + GAP + next }.orEmpty()

/** Cursor counts for itself. It says more than its changes where it leaves those out. */
private fun Entry.Call.reportedSize(): Step.Result.Lines? {
    val value = rawOutput.resultValue() ?: return null
    val added = (value["linesAdded"] ?: value["linesCreated"]).whole
    val removed = value["linesRemoved"].whole
    if (added == null && removed == null) return null
    return Step.Result.Lines(added.toCount(), removed.toCount())
}

private fun Long?.toCount(): Int = (this ?: 0).coerceIn(0, Int.MAX_VALUE.toLong()).toInt()

/** The change as Claude's program saw it in the file, with the real numbers of the lines. */
private fun JsonObject.patchLines(): List<ChangedLine> =
    this["structuredPatch"]
        .elements
        .orEmpty()
        .mapNotNull { it.fields }
        .map { place ->
            numberedLines(
                lines = place["lines"].elements.orEmpty().mapNotNull { it.string },
                firstBefore = place["oldStart"].int,
                firstAfter = place["newStart"].int,
            )
        }.joined()

private fun JsonObject.toFileChange(kind: Step.Kind): FileChange {
    val before = this["oldText"].string.orEmpty()
    return FileChange(
        path = this["path"].string,
        kind = if (before.isEmpty()) Step.Kind.Write else kind,
        lines = changedLines(before, this["newText"].string.orEmpty(), isWholeFile = before.isEmpty()),
    )
}

/** Codex sends the whole file for a new or a deleted one, and the changed places for any other. */
private fun JsonObject.toFileChange(): FileChange? {
    val path = this["path"].string ?: return null
    val target = this["kind"].fields?.words("move_path")
    val text = firstString("diff", "unified_diff", "content").orEmpty()
    return when (this["kind"].fields?.get("type").string) {
        "add" -> {
            FileChange(path, Step.Kind.Write, changedLines("", text, isWholeFile = true))
        }

        "delete" -> {
            FileChange(path, Step.Kind.Delete, changedLines(text, "", isWholeFile = true))
        }

        else -> {
            val lines = unifiedLines(text)
            val kind = if (target != null && lines.isEmpty()) Step.Kind.Move else Step.Kind.Edit
            FileChange(target ?: path, kind, lines)
        }
    }
}

private fun JsonObject.replacedLines(): List<ChangedLine>? {
    val before = firstString("old_string", "oldString") ?: return null
    val after = firstString("new_string", "newString") ?: return null
    return changedLines(before, after, isWholeFile = before.isEmpty())
}

/** Empty words count too: they say that nothing was there before. */
private fun JsonObject.firstString(vararg keys: String): String? = keys.firstNotNullOfOrNull { this[it].string }

private fun changedLines(
    before: String,
    after: String,
    isWholeFile: Boolean,
): List<ChangedLine> =
    LineDiff(linesOf(before), linesOf(after)).lines.map { line ->
        val place = (line.after ?: line.before)?.takeIf { isWholeFile }
        ChangedLine(place?.plus(1), line.text, line.kind)
    }

internal fun linesOf(text: String): List<String> =
    if (text.isEmpty()) emptyList() else text.removeSuffix("\n").split('\n').map { it.removeSuffix("\r") }

/** Reads the usual form of a patch: each place begins with `@@ -10,3 +10,4 @@`. */
private fun unifiedLines(patch: String): List<ChangedLine> {
    val places = mutableListOf<List<ChangedLine>>()
    val lines = linesOf(patch)
    var index = 0
    while (index < lines.size) {
        val head = lines[index++]
        if (!head.startsWith("@@")) continue
        val (oldStart, oldCount, newStart, newCount) =
            PLACE
                .find(head)
                ?.destructured
                ?.toList()
                .orEmpty()
                .ifEmpty { listOf("", "", "", "") }
        // The counts tell where a place ends. A removed "-- note" looks like the head of the next file.
        var oldLeft = if (oldStart.isEmpty()) Int.MAX_VALUE else oldCount.toIntOrNull() ?: 1
        var newLeft = if (newStart.isEmpty()) Int.MAX_VALUE else newCount.toIntOrNull() ?: 1
        val first = index
        while (index < lines.size && (oldLeft > 0 || newLeft > 0) && !lines[index].startsWith("@@")) {
            val mark = lines[index++].firstOrNull()
            if (mark != '+' && mark != '\\') oldLeft--
            if (mark != '-' && mark != '\\') newLeft--
        }
        places += numberedLines(lines.subList(first, index), oldStart.toIntOrNull(), newStart.toIntOrNull())
    }
    return places.joined()
}

/** Reads lines that begin with `+`, `-` or a space. */
private fun numberedLines(
    lines: List<String>,
    firstBefore: Int?,
    firstAfter: Int?,
): List<ChangedLine> {
    var before = firstBefore
    var after = firstAfter
    return lines.mapNotNull { line ->
        val text = line.drop(1)
        when (line.firstOrNull()) {
            '+' -> {
                ChangedLine(after, text, ChangedLine.Kind.Added).also { after = after?.inc() }
            }

            '-' -> {
                ChangedLine(before, text, ChangedLine.Kind.Removed).also { before = before?.inc() }
            }

            // "No newline at end of file".
            '\\' -> {
                null
            }

            else -> {
                ChangedLine(after, text).also {
                    before = before?.inc()
                    after = after?.inc()
                }
            }
        }
    }
}

/** Leaves three lines around each change. */
private fun List<ChangedLine>.withLessAround(): List<ChangedLine> {
    val isNear = BooleanArray(size)
    forEachIndexed { index, line ->
        if (line.kind == ChangedLine.Kind.Added || line.kind == ChangedLine.Kind.Removed) {
            for (near in maxOf(0, index - AROUND)..minOf(size - 1, index + AROUND)) isNear[near] = true
        }
    }
    val kept = mutableListOf<ChangedLine>()
    forEachIndexed { index, line ->
        when {
            line.kind == ChangedLine.Kind.Gap || !isNear[index] -> if (kept.lastOrNull() != GAP) kept += GAP
            else -> kept += line
        }
    }
    return kept.dropWhile { it == GAP }.dropLastWhile { it == GAP }
}

/** A whole new file can have any size, and no one reads all of it in a box. */
private fun List<ChangedLine>.bounded(): List<ChangedLine> {
    val lines =
        take(MOST_LINES).map { if (it.text.length > LONGEST_LINE) it.copy(text = it.text.cutTo(LONGEST_LINE)) else it }
    return if (size > MOST_LINES) lines + GAP else lines
}

private val PLACE = Regex("^@@ -(\\d+)(?:,(\\d+))? \\+(\\d+)(?:,(\\d+))? @@")

private val GAP = ChangedLine(number = null, text = "", kind = ChangedLine.Kind.Gap)

private const val AROUND = 3
private const val MOST_LINES = 2000
private const val LONGEST_LINE = 2000
