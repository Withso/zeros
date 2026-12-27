package build.zeros.composer.intake

/** What another app's finger holds over the chat right now. */
public sealed interface Held {
    public data object Nothing : Held

    /** Letting go attaches it. */
    public data object Welcome : Held

    /** Nothing of it can be attached. */
    public data class Refused(
        val why: Why,
    ) : Held {
        public enum class Why { Zip, Other }
    }

    public companion object {
        /**
         * Before the drop Android tells only the kinds, each one once: neither how many files there are nor their
         * names. So a file is refused here only if its kind says it all, and otherwise on its tile.
         */
        public fun of(
            mimeTypes: Collection<String>,
            rules: IntakeRules,
        ): Held {
            val kinds = mimeTypes.map { it.lowercase() }.filterNot { it == LINKS }
            return when {
                kinds.isEmpty() || kinds.any { rules.allows("", it) } -> Welcome
                kinds.all { "zip" in it && "gzip" !in it } -> Refused(Refused.Why.Zip)
                else -> Refused(Refused.Why.Other)
            }
        }

        /** Android adds it to files of any kind. */
        private const val LINKS = "text/uri-list"
    }
}
