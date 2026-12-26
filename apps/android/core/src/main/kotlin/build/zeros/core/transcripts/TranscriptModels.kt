package build.zeros.core.transcripts

/** The names of models and efforts as the Mac shows them. A test compares the models with `catalogs/models-v1.json`. */
internal object TranscriptModels {
    /** [id] itself for a model without a name here. */
    fun name(
        provider: String,
        id: String,
    ): String {
        val plain = plainId(provider, id)
        val names = NAMES[provider].orEmpty()
        return names.firstOrNull { (known, _) -> plain == known || plain.isVariantOf(known) }?.second ?: id
    }

    fun effort(
        provider: String,
        effort: String,
    ): String =
        when (effort) {
            "low" -> "Low"
            "medium" -> "Medium"
            "high" -> "High"
            "xhigh" -> "Extra High"
            "max" -> "Max"
            "persistent" -> "Persistent"
            "ultracode" -> ULTRACODE[provider] ?: "Ultra Code"
            else -> effort
        }

    /** Without the size of its context and its date, and with short names spelled out. */
    private fun plainId(
        provider: String,
        id: String,
    ): String {
        val plain =
            id
                .trimmed()
                .lowercase()
                .replace(CONTEXT, "")
                .replace(DATE, "")
        return SHORT[provider]?.get(plain) ?: plain
    }

    /** `claude-opus-5-6` begins like `claude-opus-5` and is another model. */
    private fun String.isVariantOf(id: String) = startsWith(id) && !NEXT_NUMBER.containsMatchIn(drop(id.length))

    private val CONTEXT = with(TranscriptPatterns) { Regex("""\[[^\]]*]$SPACE*$END""") }
    private val DATE = Regex("""-[0-9]{8}\z""")
    private val NEXT_NUMBER = Regex("""^[-.][0-9]{1,2}(?![0-9])""")
    private val ULTRACODE = mapOf("claude" to "Ultracode", "codex" to "Ultra")

    /** In the order of the Mac's list, where the first that fits wins. */
    internal val NAMES: Map<String, List<Pair<String, String>>> =
        mapOf(
            "claude" to
                listOf(
                    "claude-fable-5-2" to "Fable 5.2",
                    "claude-fable-5-1" to "Fable 5.1",
                    "claude-fable-5" to "Fable 5",
                    "claude-opus-5-6" to "Opus 5.6",
                    "claude-opus-5-5" to "Opus 5.5",
                    "claude-opus-5" to "Opus 5",
                    "claude-opus-4-8" to "Opus 4.8",
                    "claude-sonnet-5-6" to "Sonnet 5.6",
                    "claude-sonnet-5-5" to "Sonnet 5.5",
                    "claude-sonnet-5" to "Sonnet 5",
                    "claude-haiku-5-5" to "Haiku 5.5",
                    "claude-haiku-4-5" to "Haiku 4.5",
                ),
            "codex" to
                listOf(
                    "gpt-6.3-astra" to "GPT-6.3 Astra",
                    "gpt-6.2-sol" to "GPT-6.2 Sol",
                    "gpt-6.2-astra" to "GPT-6.2 Astra",
                    "gpt-6-astra" to "GPT-6 Astra",
                    "gpt-6.1-sol" to "GPT-6.1 Sol",
                    "gpt-6.1-terra" to "GPT-6.1 Terra",
                    "gpt-6-sol" to "GPT-6 Sol",
                    "gpt-6-luna" to "GPT-6 Luna",
                    "gpt-daybreak-blue-latest" to "Daybreak Blue",
                    "gpt-daybreak-red-latest" to "Daybreak Red",
                ),
            "cursor" to
                listOf(
                    "default" to "Auto",
                    "grok-4.7" to "Grok 4.7",
                    "grok-4.6" to "Grok 4.6",
                    "composer-2.5" to "Composer 2.5",
                    "grok-4.5" to "Cursor Grok 4.5",
                    "claude-fable-5-2" to "Claude Fable 5.2",
                    "claude-opus-5-5" to "Claude Opus 5.5",
                    "claude-sonnet-5-5" to "Claude Sonnet 5.5",
                    "claude-haiku-5-5" to "Claude Haiku 5.5",
                    "gpt-6.2-astra" to "GPT-6.2 Astra",
                    "gpt-6.2-sol" to "GPT-6.2 Sol",
                    "gpt-6.1-sol" to "GPT-6.1 Sol",
                    "gpt-6.1-terra" to "GPT-6.1 Terra",
                    "gpt-6-astra" to "GPT-6 Astra",
                    "gpt-6-sol" to "GPT-6 Sol",
                    "gpt-6-luna" to "GPT-6 Luna",
                    "gemini-4-argon" to "Gemini 4 Argon",
                    "gemini-4-carbon" to "Gemini 4 Carbon",
                    "gemini-4-neon" to "Gemini 4 Neon",
                    "gemini-4-hydrogen" to "Gemini 4 Hydrogen",
                    "muse-wonder" to "Muse Wonder",
                ),
        )

    /** What agents and people call some of them. */
    internal val SHORT: Map<String, Map<String, String>> =
        mapOf(
            "claude" to
                mapOf(
                    "opus" to "claude-opus-4-8",
                    "sonnet" to "claude-sonnet-5",
                    "haiku" to "claude-haiku-4-5",
                    "haiku-5.5" to "claude-haiku-5-5",
                    "fable" to "claude-fable-5-2",
                    "best" to "claude-opus-5-6",
                    "default" to "claude-opus-4-8",
                    "opus-4.8" to "claude-opus-4-8",
                    "opus-5" to "claude-opus-5",
                    "opus-5.5" to "claude-opus-5-5",
                    "opus-5.6" to "claude-opus-5-6",
                    "sonnet-5" to "claude-sonnet-5",
                    "sonnet-5.5" to "claude-sonnet-5-5",
                    "sonnet-5.6" to "claude-sonnet-5-6",
                    "fable-5" to "claude-fable-5",
                    "fable-5.1" to "claude-fable-5-1",
                    "fable-5.2" to "claude-fable-5-2",
                ),
            "cursor" to
                mapOf(
                    "auto" to "default",
                    "grok-4.5-xhigh" to "grok-4.5",
                ),
        )
}
