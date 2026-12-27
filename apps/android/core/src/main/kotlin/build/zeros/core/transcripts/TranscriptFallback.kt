package build.zeros.core.transcripts

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonPrimitive

/** The agent went on with another model than the chosen one, or with other settings. */
internal data class TranscriptFallback(
    val provider: String,
    val fromModel: String?,
    val toModel: String,
    /** `session` if it stays that way. */
    val scope: String?,
    val reason: String?,
    val refused: Settings? = null,
    val used: Settings? = null,
) {
    data class Settings(
        val effort: String?,
        val isFast: Boolean,
    )

    val sentence: String
        get() {
            val model = nameInSentence(toModel)
            return when {
                provider == "codex" && reason == "cybersecurity" -> {
                    "Model fallback to $model because of a cybersecurity-related safety check"
                }

                reason == "unavailable" && !fromModel.isNullOrEmpty() -> {
                    "Model fallback to $model because ${nameInSentence(fromModel)} isn't available for this account"
                }

                reason == "settings" -> {
                    val ran = words(used) ?: "default settings"
                    "Model fallback to $model $ran because $agent rejected ${words(refused) ?: "the selected settings"}"
                }

                scope == "session" -> {
                    "Model switched to $model"
                }

                else -> {
                    "Model fallback used $model"
                }
            }
        }

    private val agent: String
        get() =
            when (provider) {
                "cursor" -> "Cursor"
                "codex" -> "Codex"
                else -> "Claude"
            }

    /** People say "Sol 6.2" where the list of models says "GPT-6.2 Sol". */
    private fun nameInSentence(model: String): String {
        val name = TranscriptModels.name(provider, model)
        return if (provider == "codex") name.replace(GPT_NAME, "$2 $1") else name
    }

    private fun words(settings: Settings?): String? =
        listOfNotNull(
            settings?.effort?.takeIf { it.isNotEmpty() }?.let { TranscriptModels.effort(provider, it) },
            "Fast".takeIf { settings?.isFast == true },
        ).joinToString(" ").ifEmpty { null }

    companion object {
        private val GPT_NAME = with(TranscriptPatterns) { Regex("^GPT-([0-9.]+)$SPACE+($ANY+)$END") }

        /** From a message that says so itself. */
        fun of(fallback: JsonObject) =
            TranscriptFallback(
                provider = checkNotNull(fallback.textOf("provider")),
                fromModel = fallback.textOf("fromModel"),
                toModel = checkNotNull(fallback.textOf("toModel")),
                scope = fallback.textOf("scope"),
                reason = fallback.textOf("reason"),
                refused = settings(fallback.valueOf("fromSettings")),
                used = settings(fallback.valueOf("toSettings")),
            )

        private fun settings(settings: JsonElement?) =
            settings?.fields?.let {
                Settings(it.textOf("effort"), isFast = it.valueOf("fast")?.jsonPrimitive?.booleanOrNull == true)
            }

        /** From the step that older cloud computers saved instead. Null if it isn't about a real model. */
        fun ofStep(
            input: JsonObject,
            isInHelper: Boolean,
        ): TranscriptFallback? {
            val model = input.textOf("toModel")?.takeUnless { it.isEmpty() || it == NO_MODEL } ?: return null
            val why = input.textOf("reason")
            val reason =
                when (why) {
                    "highRiskCyberActivity" -> "cybersecurity"
                    "refusal", "overloaded" -> why
                    else -> "unknown"
                }
            val isLocal = isInHelper || input.textOf("scope") == "local" || reason == "overloaded"
            return TranscriptFallback(
                provider = if (reason == "cybersecurity" || model.startsWith("gpt-")) "codex" else "claude",
                fromModel = input.textOf("fromModel"),
                toModel = model,
                scope = if (isLocal) "local" else "session",
                reason = reason,
            )
        }

        /** What Claude calls the model of its own error messages. */
        const val NO_MODEL = "<synthetic>"
    }
}
