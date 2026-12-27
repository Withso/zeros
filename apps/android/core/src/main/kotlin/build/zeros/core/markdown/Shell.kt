package build.zeros.core.markdown

/** Words after which another command begins. */
private val BEFORE_COMMAND = "if then elif else fi while until do done esac time { } !".split(' ').toSet()
private val BEFORE_NAME = setOf("for", "case", "select", "function")
private val VALUE = Regex("[A-Za-z_][A-Za-z0-9_]*\\+?=.*")
private val TEXT_FOLLOWS = Regex("<<-?[ \\t]*[\"']?(\\w+)[\"']?")

internal fun CodePainter.paintShell() {
    val hasOutput = code.startsWith("$ ") || "\n$ " in code
    var isCommand = true
    var isBeforeIn = false
    var lastLineOfText: String? = null
    while (!isAtEnd) {
        val isLineStart = at == 0 || (before == '\n' && code.getOrNull(at - 2) != '\\')
        when {
            isLineStart && lastLineOfText != null -> {
                paint(endOfText(lastLineOfText), CodePart.Kind.Text)
                lastLineOfText = null
            }

            isLineStart && hasOutput && !startsWith("$ ") -> {
                paint(lineEnd() + 1, CodePart.Kind.Plain)
            }

            isLineStart && startsWith("$ ") -> {
                paint(at + 2, CodePart.Kind.Plain)
            }

            now.isWhitespace() -> {
                if (now == '\n') isCommand = true
                paint(at + 1, CodePart.Kind.Plain)
            }

            now == '#' && isAfterSpace -> {
                paint(lineEnd(), CodePart.Kind.Remark)
            }

            // Also joins two lines.
            now == '\\' -> {
                paint(at + 2, CodePart.Kind.Plain)
            }

            now in "\"'`" -> {
                if (isAfterSpace) isCommand = false
                paint(endOfQuote(now.toString(), canHoldLines = true), CodePart.Kind.Text)
            }

            now in "&|;" -> {
                isCommand = true
                paint(at + 1, CodePart.Kind.Sign)
            }

            now in "<>" -> {
                isCommand = false
                if (!startsWith("<<<")) TEXT_FOLLOWS.matchAt(code, at)?.let { lastLineOfText = it.groupValues[1] }
                val end = (at until code.length).firstOrNull { code[it] !in "<>&" } ?: code.length
                paint(end, CodePart.Kind.Sign)
            }

            now in "()" -> {
                isCommand = now == '('
                paint(at + 1, CodePart.Kind.Plain)
            }

            else -> {
                val end = endOfShellWord()
                val word = code.substring(at, end)
                val kind =
                    when {
                        word.length > 1 && word.startsWith('-') -> CodePart.Kind.Option
                        isCommand && (word in BEFORE_COMMAND || word in BEFORE_NAME) -> CodePart.Kind.Word
                        isBeforeIn && word == "in" -> CodePart.Kind.Word
                        isCommand && !VALUE.matches(word) -> CodePart.Kind.Name
                        else -> CodePart.Kind.Plain
                    }
                if (isCommand && word in BEFORE_NAME) isBeforeIn = true
                if (word == "in") isBeforeIn = false
                isCommand = isCommand && (word in BEFORE_COMMAND || word == "sudo" || VALUE.matches(word))
                // An option is green only up to its value, as in `--name=value`.
                paint(at + if (kind == CodePart.Kind.Option) word.substringBefore('=').length else word.length, kind)
            }
        }
    }
}

private fun CodePainter.endOfShellWord(): Int {
    var end = at
    while (end < code.length && !code[end].isWhitespace() && code[end] !in "&|;<>()\"'`") {
        end += if (code[end] == '\\') 2 else 1
    }
    return minOf(end, code.length)
}

private fun CodePainter.endOfText(lastLine: String): Int {
    var start = at
    while (start < code.length) {
        val end = code.indexOf('\n', start).let { if (it < 0) code.length else it }
        if (code.substring(start, end).trim() == lastLine) return end
        start = end + 1
    }
    return code.length
}
