package build.zeros.core.turns

import kotlinx.serialization.json.JsonObject

/**
 * The command that an agent ran, without the `bash -lc '…'` that its program puts around it. A command that needs a
 * real shell to understand it stays as it is, because a wrong guess would show something that never ran.
 */
internal fun JsonObject.command(): String? {
    val command = this["command"] ?: this["cmd"] ?: this["script"]
    val words = command.elements?.map { it.string ?: return null }
    if (words != null) return shellBody(words) ?: words.joinToString(" ", transform = ::quoted)
    val text = command.string?.takeIf { it.isNotBlank() } ?: return null
    return shellWords(text)?.let(::shellBody) ?: text
}

/** The words of a command that is one plain call of a program. Null for anything with pipes, variables and the like. */
internal fun JsonObject.plainCommand(): List<String>? =
    command()?.takeIf { '\n' !in it && it.length <= LONGEST_PLAIN }?.let(::shellWords)

private fun shellBody(words: List<String>): String? {
    if (words.isEmpty() || !SHELL.matches(words[0])) return null
    val rest = words.drop(1).dropWhile { it == "-l" || it == "-i" }
    return if (rest.size == 2 && COMMAND_FLAG.matches(rest[0])) rest[1] else null
}

private fun quoted(word: String): String = if (PLAIN_WORD.matches(word)) word else "'${word.replace("'", "'\\''")}'"

/** Splits a command as a shell does. Null where the shell would put in something of its own. */
private fun shellWords(command: String): List<String>? {
    val words = mutableListOf<String>()
    val word = StringBuilder()
    var isInWord = false
    var quote: Char? = null
    var index = 0
    while (index < command.length) {
        val char = command[index++]
        when {
            quote == '\'' -> {
                if (char == '\'') quote = null else word.append(char)
            }

            char == '\\' -> {
                val next = command.getOrNull(index++) ?: return null
                if (quote == '"' && next !in ESCAPED_IN_QUOTES) word.append('\\')
                if (next != '\n') word.append(next)
                isInWord = true
            }

            char == quote -> {
                quote = null
            }

            quote == null && (char == '\'' || char == '"') -> {
                quote = char
                isInWord = true
            }

            char == '$' || char == '`' || (quote == null && char in OPERATORS) -> {
                return null
            }

            quote == null && char.isWhitespace() -> {
                if (isInWord) words += word.toString()
                word.setLength(0)
                isInWord = false
            }

            else -> {
                word.append(char)
                isInWord = true
            }
        }
    }
    if (quote != null) return null
    if (isInWord) words += word.toString()
    return words
}

private val SHELL = Regex("(?:.*/)?(?:ba|z|da|k)?sh")
private val COMMAND_FLAG = Regex("-[li]*c[li]*")
private val PLAIN_WORD = Regex("[\\w./:=+-]+")
private const val ESCAPED_IN_QUOTES = "$`\"\\\n"
private const val OPERATORS = ";&|<>()*?[]{}~#"
private const val LONGEST_PLAIN = 1000
