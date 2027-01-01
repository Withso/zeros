package build.zeros.core.turns

import build.zeros.core.asks.Answered
import build.zeros.core.composer.TileContent
import build.zeros.core.markdown.Block
import build.zeros.core.send.PromptSpeed
import build.zeros.core.transcripts.Handoff
import build.zeros.core.trouble.Stopped

/** One thing that a chat shows, in the order in which it stands there. */
public sealed interface ChatItem {
    /** Stays the same while the agent works on it. */
    public val id: String
}

/** What a person wrote. */
public data class Asked(
    override val id: String,
    val text: String,
    val at: Long,
    val attachments: List<Attachment> = emptyList(),
    /** Somebody else than the person who reads, or another chat whose agent wrote it. */
    val author: Author? = null,
    /** The agent doesn't have it yet. */
    val isOnItsWay: Boolean = false,
    /**
     * If the person can say it in another way, and the chat goes on from there. False for what Zeros or the agent of
     * another chat wrote, and for what joined a turn that was running.
     */
    val canChange: Boolean = true,
    val handoff: Handoff? = null,
    val names: List<NamedPart> = emptyList(),
    /** The original request when the page begins with a follow-up and the earlier rows are still missing. */
    val original: Asked? = null,
    /** The request behind a retry whose bubble says only Continue. */
    val editText: String? = null,
    val speed: PromptSpeed? = null,
) : ChatItem

public data class Author(
    /** Null while the lookup is pending. A missing author instead means the viewer. */
    val name: String?,
    val picture: String? = null,
    val withoutReceipt: Boolean = false,
)

/** Everything the agent did between two of its messages. It stands in the chat as one line and opens as a sheet. */
public data class Group(
    override val id: String,
    val steps: List<Step>,
    /** What the line says, in the order in which it happened first. */
    val counts: List<Count>,
    val failed: Int = 0,
    /** Opening message of the turn whose files lead these steps. */
    val changedTurn: String? = null,
) : ChatItem {
    /** Whether a step came from the message with this [id]. One message can have several. */
    public fun has(id: String): Boolean = steps.any { it.id == id || it.id.startsWith("$id/") }
}

/** How often one thing happened in a [Group]. */
public data class Count(
    val activity: Activity,
    val times: Int,
    /** One of them hasn't ended. */
    val isRunning: Boolean = false,
)

public enum class Activity { Explored, SawPictures, Edited, Wrote, Ran, Searched, Used, Thought, Said }

/** What the agent wrote. */
public data class Said(
    override val id: String,
    /** As the agent wrote it, for Copy and Share. */
    val text: String,
    val blocks: List<Block>,
    val at: Long,
    /** The turn's last words, and not a message in between. */
    val isAnswer: Boolean = false,
    val isBeingWritten: Boolean = false,
) : ChatItem

/** The end of a turn, with Copy and Share for its answer. */
public data class TurnEnd(
    override val id: String,
    /** Empty if the agent changed files and said nothing. */
    val answer: String,
    val details: Details?,
    /** The id of the message that began the turn. What the server says about the turn lies on that. */
    val turn: String? = null,
    /** Files are different since this turn. */
    val hasChanges: Boolean = false,
) : ChatItem

/** Helper agents that were sent out together. */
public data class Helpers(
    override val id: String,
    val helpers: List<Helper>,
) : ChatItem

/** A note where something changed for the whole chat. */
public data class Turning(
    override val id: String,
    val what: Change,
    /** An inferred change belongs to the prompt that introduced this answer. */
    val promptId: String? = null,
) : ChatItem {
    public sealed interface Change {
        /** The chat got a summary, so that the agent can go on. */
        public data object MadeRoom : Change

        public data class ToMode(
            val mode: Mode,
        ) : Change

        /** The name as people know it, for example "Sonnet 5.6". */
        public data class ToModel(
            val name: String,
        ) : Change

        public data class ToAgent(
            val name: String,
        ) : Change

        /** The pull request of the workspace. */
        public data class Merged(
            val number: Int,
        ) : Change

        /** Work that the agent had handed to another chat is over, and this chat goes on by itself. */
        public data object ChatFinished : Change
    }

    public enum class Mode { FullAccess, Plan }
}

/** The last line of a chat while the agent works: what it does at this moment. */
public data class Working(
    override val id: String,
    val now: Now,
    val since: Long?,
    /** The id of the [Group] that a tap opens. */
    val opens: String? = null,
) : ChatItem

/** What an agent does at this moment. */
public sealed interface Now {
    public data class Doing(
        val step: Step,
    ) : Now

    public data object Thinking : Now

    /** Only the moving mark, below the words that appear. */
    public data object Writing : Now

    public data object MakingRoom : Now

    public data class WaitingForHelpers(
        val count: Int,
    ) : Now

    public data object WaitingForTasks : Now

    /** The person tapped Stop, and the agent hasn't stopped yet. */
    public data object Stopping : Now

    /** The agent lost its connection to the model and tries again by itself. */
    public data object Reconnecting : Now
}

/** Something that this version of the app can't show. */
public data class Unreadable(
    override val id: String,
) : ChatItem

public data class Attachment(
    val name: String,
    val mimeType: String,
    val kind: Kind,
    val size: Long? = null,
    /** A small picture as a `data:` address. */
    val thumbnail: String? = null,
    /** Where the file lies on the cloud computer. */
    val path: String? = null,
    /** Names the file on the server. */
    val attachmentId: String? = null,
    val chat: TileContent.Chat? = null,
) {
    public enum class Kind { Image, Text, File }
}

/** The small print of an answer. */
public data class Details(
    val finishedAt: Long,
    val workedFor: Long,
    val model: String?,
    val effort: String?,
    val read: Long?,
    val readFromMemory: Long?,
    val written: Long?,
    /** In US dollars. */
    val cost: Double?,
    val isCostEstimated: Boolean = false,
)

/** Questions of the agent with the answers to them, or a plan that the person approved or rejected. */
public data class Decided(
    override val id: String,
    val answered: Answered,
) : ChatItem

/** Below the last thing that a turn did before somebody stopped it. */
public data class StoppedTurn(
    override val id: String,
    val stopped: Stopped,
) : ChatItem
