package build.zeros.core.turns

/** The names that people know for the ids in saved messages. An id without a known name stays as it is. */
internal object Names {
    fun agent(id: String): String =
        when {
            id.isAgent("claude") -> "Claude Code"
            id.isAgent("codex") -> "Codex"
            id.isAgent("cursor") -> "Cursor"
            else -> id
        }

    /** "Opus 5.6" for `claude-opus-5-6[1m]`, "GPT-6.2 Sol" for `gpt-6.2-sol`. */
    fun model(id: String): String {
        val plain = id.trim().substringBefore('[')
        if (plain == "default") return "Auto"
        val parts = plain.replace(date, "").split('-').filter { it.isNotEmpty() }
        val maker = parts.firstOrNull()
        return when {
            !simpleId.matches(plain) -> id.trim()
            maker == "claude" && parts.size > 1 -> claude(parts.drop(1))
            maker == "gpt" && parts.size > 1 -> gpt(parts.drop(1))
            maker in makers -> parts.joinToString(" ") { it.capitalized() }
            else -> id.trim()
        }
    }

    /** "High" for `high`. */
    fun effort(
        id: String,
        agent: String?,
    ): String =
        when (id) {
            "xhigh" -> {
                "Extra High"
            }

            "ultracode", "ultra" -> {
                when {
                    agent.isAgent("claude") -> "Ultracode"
                    agent.isAgent("codex") -> "Ultra"
                    else -> "Ultra Code"
                }
            }

            else -> {
                id.capitalized()
            }
        }

    /** The older ones have the number in front: `claude-3-5-sonnet`. */
    private fun claude(parts: List<String>): String {
        val (numbers, words) = parts.partition { part -> part.all { it in '0'..'9' } }
        val name = words.joinToString(" ") { it.capitalized() }
        return listOf(name, numbers.joinToString(".")).filter { it.isNotEmpty() }.joinToString(" ")
    }

    /** One without a number has only its name: `gpt-daybreak-blue-latest`. */
    private fun gpt(parts: List<String>): String {
        val words = parts.filter { it != "latest" }.joinToString(" ") { it.capitalized() }
        return if (parts.first().first() in '0'..'9') "GPT-$words" else words
    }

    private fun String.capitalized() = replaceFirstChar { it.uppercaseChar() }

    private val makers = setOf("claude", "opus", "sonnet", "haiku", "gemini", "grok", "composer", "muse")
    private val simpleId = Regex("[a-z0-9.]+(-[a-z0-9.]+)*")
    private val date = Regex("-\\d{8}$")
}

/** Some ids say more than the name, for example `claude-code`. */
internal fun String?.isAgent(name: String): Boolean = this?.contains(name, ignoreCase = true) == true
