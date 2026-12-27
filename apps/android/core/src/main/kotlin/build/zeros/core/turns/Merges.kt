package build.zeros.core.turns

/** Puts each pull request that was merged between the turns where it happened. */
internal class Merges(
    merges: List<Merge>,
    turns: List<Turn>,
) {
    private val waiting =
        ArrayDeque(
            // One from before is not of this chat, or belongs to a page that isn't here yet.
            merges.filter { it.at >= (turns.firstOrNull()?.begunAt ?: Long.MAX_VALUE) }.sortedBy { it.at },
        )

    fun before(turn: Turn): List<Turning> {
        val at = turn.begunAt ?: return emptyList()
        return next { it.at < at }
    }

    val rest: List<Turning> get() = next { true }

    private fun next(isNext: (Merge) -> Boolean): List<Turning> =
        buildList {
            while (waiting.firstOrNull()?.let(isNext) == true) {
                val number = waiting.removeFirst().number
                add(Turning("merged-$number", Turning.Change.Merged(number)))
            }
        }
}
