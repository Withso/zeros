package build.zeros.core.changes

/**
 * The lines of [patch], which is what Git says about one file. Null if it names no line, as for a file that only moved.
 */
internal fun patchContent(patch: String): FileContent? {
    val rows = FileRows()
    var isBinary = false
    var oldLine = 0
    var newLine = NOWHERE

    // How much of the part that is being read is still to come. Only this tells a removed "-- a" from the next file.
    var oldLeft = 0
    var newLeft = 0

    var start = 0
    while (start < patch.length && !rows.isFull) {
        val end = patch.indexOf('\n', start).let { if (it < 0) patch.length else it }
        val sign = patch[start]
        if (sign == '\\') {
            rows.add(FileRow.NoLineEnd)
        } else if (oldLeft > 0 || newLeft > 0) {
            // Some programs drop the space of an empty line.
            val text = minOf(start + 1, end)
            when (sign) {
                '-' -> {
                    rows.line(LineKind.Removed, oldLine, patch, text, end)
                }

                '+' -> {
                    rows.line(LineKind.Added, newLine, patch, text, end)
                }

                else -> {
                    rows.line(LineKind.Same, newLine, patch, text, end)
                }
            }
            if (sign != '+') {
                oldLine++
                oldLeft--
            }
            if (sign != '-') {
                newLine++
                newLeft--
            }
        } else if (patch.startsWith("@@ ", start)) {
            val part = PART.find(patch.substring(start, end))?.groupValues?.map { it.toIntOrNull() }
            if (part != null) {
                val before = newLine
                oldLine = part[1] ?: 0
                oldLeft = part[2] ?: 1
                newLine = part[3] ?: 0
                newLeft = part[4] ?: 1
                if (newLine > before) rows.add(FileRow.Gap(newLine - before))
            }
        } else if (patch.startsWith("diff --git ", start)) {
            newLine = NOWHERE
        } else if (patch.startsWith("Binary files ", start) || patch.startsWith("GIT binary patch", start)) {
            isBinary = true
        }
        start = end + 1
    }
    return when {
        !rows.isEmpty -> rows.content()
        isBinary -> FileContent.Binary
        else -> null
    }
}

/** No line of the file was shown yet, so nothing is left out either. */
private const val NOWHERE = Int.MAX_VALUE

/** `@@ -48,16 +48,17 @@`, where a number of lines that is 1 is left out. */
private val PART = Regex("^@@ -(\\d+)(?:,(\\d+))? \\+(\\d+)(?:,(\\d+))? @@")
