package build.zeros.core.asks

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import java.time.Instant

/** One or several questions, answered together. */
public data class Question(
    override val id: String,
    override val chatId: String,
    override val agent: ServerValue<AgentId>?,
    override val executionId: String?,
    val items: List<Item>,
    /** False for one that the agent goes on without. */
    val agentWaits: Boolean,
    /** When it goes by itself and nothing else happens. */
    val skipsAt: Instant?,
    /** When the server stops the whole turn for want of an answer. */
    val stopsAt: Instant?,
    val canDecline: Boolean,
) : Ask {
    public data class Item(
        val id: String,
        val prompt: String,
        val header: String?,
        val options: List<Option>,
        val takesSeveral: Boolean,
        /** The person's own words are an answer too. */
        val takesWords: Boolean,
        val isSecret: Boolean,
        /** What stands in the field for own words at first. */
        val suggestion: String?,
        val takesEmptyWords: Boolean,
        /** Blanks around the words count. */
        val keepsBlanks: Boolean,
    ) {
        /** What is chosen when the card appears. */
        public val first: Pick
            get() = Pick(options.filter { it.isPreselected }.mapTo(LinkedHashSet()) { it.id }, suggestion)

        /** [pick] after a tap on an option. */
        public fun tap(
            pick: Pick,
            optionId: String,
        ): Pick {
            val option = options.find { it.id == optionId } ?: return pick
            val exclusive = options.filter { it.isExclusive }.mapTo(HashSet()) { it.id }
            return when {
                !takesSeveral -> Pick(setOf(optionId))
                optionId in pick.options -> pick.copy(options = pick.options - optionId)
                option.isExclusive -> pick.copy(options = setOf(optionId))
                else -> pick.copy(options = pick.options - exclusive + optionId)
            }
        }

        /** [pick] with the person's own words. They replace an option where only one answer counts. */
        public fun write(
            pick: Pick,
            words: String?,
        ): Pick = if (takesSeveral) pick.copy(words = words) else Pick(words = words)

        /** Whether the server would take it. */
        public fun takes(pick: Pick): Boolean = reply(pick) != null

        internal fun reply(pick: Pick): Reply? {
            val words = pick.words?.let { if (keepsBlanks) it else it.trim() }
            val counts = words != null && (words.isNotEmpty() || (takesEmptyWords && pick.options.isEmpty()))
            val fits =
                options.count { it.id in pick.options } == pick.options.size &&
                    pick.options.size <= (if (takesSeveral) Reply.MAX_OPTIONS else 1) &&
                    (counts || pick.options.isNotEmpty()) &&
                    (!counts || (takesWords && Reply.takes(words)))
            if (!fits) return null
            return Reply(id, options.map { it.id }.filter { it in pick.options }, words.takeIf { counts })
        }
    }

    public data class Option(
        val id: String,
        val label: String,
        val description: String?,
        /** Text that shows what the option would look like. */
        val preview: String?,
        val isRecommended: Boolean,
        val isPreselected: Boolean,
        /** It goes with no other option. */
        val isExclusive: Boolean,
        /** A page to open in the browser when this is the answer. */
        val link: String?,
    )
}

/** What the person chose for one question. */
public data class Pick(
    val options: Set<String> = emptySet(),
    val words: String? = null,
) {
    /** The words can be a secret. */
    override fun toString(): String = "Pick(options=$options, words=${if (words == null) "none" else "hidden"})"
}

/** The answer to one question as the server wants it. */
internal class Reply(
    val questionId: String,
    val options: List<String>,
    val words: String?,
) {
    companion object {
        const val MAX_OPTIONS = 256
        private const val MAX_WORDS = 1 shl 20

        fun takes(words: String): Boolean = words.length <= MAX_WORDS && '\u0000' !in words
    }
}
