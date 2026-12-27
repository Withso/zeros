package build.zeros.core.turns

/** What a chat shows depends on this too, besides its saved messages. */
public data class LiveState(
    /** The agent works. Null if nobody knows; then the last turn says it. */
    val isWorking: Boolean? = null,
    /** A question, a permission or a plan is open. The agent waits for the person then. */
    val isAskingPerson: Boolean = false,
    /** The setting "In-between messages". Without it they are steps of the groups. */
    val showsInBetween: Boolean = true,
    /** Who wrote a message, by its id. Only other people than the one who reads. */
    val authors: Map<String, Author> = emptyMap(),
    /** Null if nobody knows; then the saved messages say it. Empty for a workspace that sleeps. */
    val background: LiveBackground? = null,
    /** The pull requests of the workspace that were merged. No message says it. */
    val merges: List<Merge> = emptyList(),
)

public data class Merge(
    val number: Int,
    /** When, in the time of the server. */
    val at: Long,
)

/** What goes on beside the agent at this moment. */
public data class LiveBackground(
    val tasks: List<LiveTask>,
    /** The agent has nothing to do until one of them ends. */
    val isAwaited: Boolean = false,
)

public data class LiveTask(
    val id: String,
    val name: String,
    /** `local_bash`, `local_agent` and so on. */
    val type: String?,
    val command: String?,
    val startedAt: Long,
)
