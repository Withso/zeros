package build.zeros.core.turns

/** An agent that the agent of the chat sent out with a task of its own. */
public data class Helper(
    val id: String,
    val name: String,
    /** What it was told to do. */
    val task: String?,
    val state: Step.State,
    val startedAt: Long,
    val endedAt: Long?,
    /** The second line of its row. */
    val line: Line?,
    /** Its own groups and messages, as in a chat. */
    val items: List<ChatItem>,
    /** It goes on after the answer of the agent that sent it out. */
    val isInBackground: Boolean = false,
) {
    public sealed interface Line {
        /** While it works. */
        public data class Doing(
            val now: Now,
        ) : Line

        /** The first line of what it reported, or why it failed. */
        public data class Said(
            val text: String,
        ) : Line
    }
}

/** What goes on after the answer. It stands above the message field. */
public data class Background(
    val helpers: List<Helper> = emptyList(),
    val tasks: List<BackgroundTask> = emptyList(),
) {
    val isEmpty: Boolean get() = helpers.isEmpty() && tasks.isEmpty()
}

/** A command that goes on by itself: a preview, or a watch on something. */
public data class BackgroundTask(
    val id: String,
    val name: String,
    val command: String?,
    val startedAt: Long,
    val endedAt: Long? = null,
    val state: Step.State = Step.State.Running,
    /** What it printed can be read. */
    val hasOutput: Boolean = false,
)
