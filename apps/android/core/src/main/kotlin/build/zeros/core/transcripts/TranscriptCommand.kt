package build.zeros.core.transcripts

import build.zeros.core.transcripts.TranscriptPatterns.ANY
import build.zeros.core.transcripts.TranscriptPatterns.END
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement

/** Reads a command without running it. */
internal object TranscriptCommand {
    /** The words of the one plain command in a step's input. Null if a shell would have to work anything out first. */
    fun words(input: JsonElement?): List<String>? {
        val fields = input.fields
        val command = fields.valueOf("command") ?: fields.valueOf("cmd") ?: fields.valueOf("script")
        val words =
            if (command is JsonArray) {
                command.map { it.asText ?: return null }
            } else {
                command.asText?.takeIf { it.length <= LONGEST }?.let(::split) ?: return null
            }
        return if (startsShell(words)) split(words.last()) else words
    }

    /** `bash -lc "…"` and the like. */
    private fun startsShell(words: List<String>): Boolean {
        if (!SHELL.containsMatchIn(words.firstOrNull().orEmpty())) return false
        val rest = words.drop(1).dropWhile { it == "-l" || it == "-i" }
        return rest.size == 2 && RUN.matches(rest.first())
    }

    private fun split(command: String): List<String>? {
        val words = mutableListOf<String>()
        val word = StringBuilder()
        var hasWord = false
        var quote: Char? = null
        var index = 0
        while (index < command.length) {
            val char = command[index]
            when {
                quote == '\'' -> {
                    if (char == '\'') quote = null else word.append(char)
                }

                char == '\\' -> {
                    val next = command.getOrNull(++index) ?: return null
                    // Within double quotes the backslash stays, except before these.
                    if (quote == '"' && next !in "\$`\"\\\n") word.append('\\')
                    if (next != '\n') word.append(next)
                    hasWord = true
                }

                char == quote -> {
                    quote = null
                }

                quote == null && (char == '\'' || char == '"') -> {
                    quote = char
                    hasWord = true
                }

                char == '$' || char == '`' || (quote == null && char in SHELL_SIGNS) -> {
                    return null
                }

                quote == null && char.isTranscriptSpace -> {
                    if (hasWord) words += word.toString()
                    word.clear()
                    hasWord = false
                }

                else -> {
                    word.append(char)
                    hasWord = true
                }
            }
            index++
        }
        if (quote != null) return null
        if (hasWord) words += word.toString()
        return words
    }

    private const val LONGEST = 64_000

    /** A line break ends a command, too. */
    private const val SHELL_SIGNS = ";&|<>()*?[]{}~#\n\r"
    private val SHELL = Regex("^(?:$ANY*/)?(?:ba|z|da|k)?sh$END")
    private val RUN = Regex("-[li]*c[li]*")
}
