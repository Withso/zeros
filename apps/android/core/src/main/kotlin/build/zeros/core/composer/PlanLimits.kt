package build.zeros.core.composer

import build.zeros.core.WireJson
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.decodeFromJsonElement
import java.time.Instant

/** How much of a person's plan with the maker of the agent is used. */
public data class PlanLimits(
    /** "Claude Max" */
    val plan: String,
    val limits: List<Limit>,
) {
    public data class Limit(
        val kind: Kind,
        /** From 0 to 1. */
        val used: Float,
        /** When all of it is there again. */
        val backAt: Instant?,
    )

    public enum class Kind { FiveHours, Week, CursorModels, OtherModels }
}

/**
 * The plan in the form in which Zeros on the Mac knows it. No workspace of Cloud says it yet. Null when nothing of
 * it can be shown.
 */
public fun planLimits(answer: JsonElement): PlanLimits? {
    val snapshot =
        try {
            WireJson.decodeFromJsonElement<UsageSnapshot>(answer)
        } catch (_: IllegalArgumentException) {
            return null
        }
    val maker =
        when (snapshot.provider) {
            CLAUDE -> "Claude"
            CODEX -> "ChatGPT"
            CURSOR -> "Cursor"
            else -> return null
        }
    val limits = snapshot.windows.orEmpty().mapNotNull { it.limit }
    return if (limits.isEmpty()) null else PlanLimits(planName(maker, snapshot.plan.orEmpty()), limits)
}

/** "max" is "Claude Max", and "ChatGPT Pro" stays as it is. */
private fun planName(
    maker: String,
    plan: String,
): String {
    val words =
        plan
            .split(' ', '_', '-')
            .filter { it.isNotEmpty() }
            .joinToString(" ") { word -> word.replaceFirstChar { it.uppercaseChar() } }
    val rest = if (words.startsWith(maker, ignoreCase = true)) words.drop(maker.length).trim() else words
    return "$maker $rest".trim()
}

@Serializable
private class UsageSnapshot(
    val provider: String?,
    val plan: String?,
    val windows: List<Window>?,
) {
    @Serializable
    class Window(
        val id: String?,
        val usedPercent: Double?,
        /** In milliseconds since 1970. */
        val resetsAt: Double?,
    ) {
        val limit: PlanLimits.Limit?
            get() {
                val kind =
                    when (id) {
                        "five-hour" -> PlanLimits.Kind.FiveHours
                        "weekly" -> PlanLimits.Kind.Week
                        "cursor" -> PlanLimits.Kind.CursorModels
                        "third-party" -> PlanLimits.Kind.OtherModels
                        else -> return null
                    }
                val used = (usedPercent ?: return null) / 100
                val backAt = resetsAt?.let { Instant.ofEpochMilli(it.toLong()) }
                return PlanLimits.Limit(kind, used.coerceIn(0.0, 1.0).toFloat(), backAt)
            }
    }
}
