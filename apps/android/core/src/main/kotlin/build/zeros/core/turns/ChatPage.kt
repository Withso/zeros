package build.zeros.core.turns

import build.zeros.core.asks.Answered

/** A chat as the person reads it. */
public data class ChatPage(
    val items: List<ChatItem>,
    /** When the chat began. Null while older messages aren't here yet. */
    val startedAt: Long?,
    val background: Background = Background(),
    /** The groups behind the [Working] lines of the agent and its helpers. They aren't in [items] yet. */
    val open: List<Group> = emptyList(),
    /** Tasks that were in [background] and are over now. */
    val endedTasks: List<BackgroundTask> = emptyList(),
    /** Tasks that were in [background] when the connection was lost, so that an open page stays. */
    val unheardTasks: List<BackgroundTask> = emptyList(),
) {
    /** A helper of the agent, or one that another helper sent out. */
    public fun helper(id: String): Helper? = helpers().firstOrNull { it.id == id }

    /**
     * A group of the agent or of one of its helpers. It is also found by each of its messages, because a group that was
     * cut by the first page is called after its first message on that page.
     */
    public fun group(id: String): Group? = groups().firstOrNull { it.id == id } ?: groups().firstOrNull { it.has(id) }

    public fun task(id: String): BackgroundTask? =
        (background.tasks + endedTasks + unheardTasks).firstOrNull { it.id == id }

    public fun asked(id: String): Asked? = items.filterIsInstance<Asked>().firstOrNull { it.id == id }

    /** What the agent or a helper wrote. */
    public fun said(id: String): Said? = everything().filterIsInstance<Said>().firstOrNull { it.id == id }

    /** A plan that the person approved or rejected. */
    public fun plan(id: String): Answered.PlanReview? =
        items.firstOrNull { it.id == id }?.let { (it as? Decided)?.answered as? Answered.PlanReview }

    /** A step of the agent or of one of its helpers. */
    public fun step(id: String): Step? = groups().flatMap { it.steps }.firstOrNull { it.id == id }

    /** The small print of the turn that ends with [id]. */
    public fun details(id: String): Details? = items.filterIsInstance<TurnEnd>().firstOrNull { it.id == id }?.details

    private fun groups(): Sequence<Group> = open.asSequence() + everything().filterIsInstance<Group>()

    private fun everything(): Sequence<ChatItem> = items.asSequence() + helpers().flatMap { it.items }

    private fun helpers(): Sequence<Helper> = items.helpers() + background.helpers.asSequence().withTheirs()
}

private fun List<ChatItem>.helpers(): Sequence<Helper> =
    asSequence().filterIsInstance<Helpers>().flatMap { it.helpers }.withTheirs()

private fun Sequence<Helper>.withTheirs(): Sequence<Helper> = flatMap { sequenceOf(it) + it.items.helpers() }
