package build.zeros.core.turns

import build.zeros.core.send.PromptSpeed
import build.zeros.core.transcripts.Handoff
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** What a saved message says, with only the fields that the app uses. */
internal sealed interface Entry {
    val id: String
    val at: Long

    /** The call of the helper agent that this belongs to. Null for the agent of the chat. */
    val parent: String?

    /** What a person wrote. It begins a turn, unless [joins] names the turn it was added to. */
    data class Person(
        override val id: String,
        override val at: Long,
        val text: String,
        val attachments: List<Attachment>,
        val summary: Summary?,
        val joins: String?,
        /** False if this version can't read the message. It begins a turn all the same. */
        val isReadable: Boolean = true,
        /** Zeros wrote it, to tell the agent what happened in another chat. */
        val isNote: Boolean = false,
        /** What Zeros sent it for, as `create-pr`. Null for words of a person or of an agent. */
        val action: String? = null,
        /** The title of the chat whose agent wrote it, which may be blank. Null if no agent did. */
        val from: String? = null,
        val handoff: Handoff? = null,
        val names: List<NamedPart> = emptyList(),
        val editText: String? = null,
    ) : Entry {
        override val parent: String? get() = null

        /** Work that the agent had handed to another chat is over. */
        val isChatFinished: Boolean get() = action == "handover-result"

        /** A person wrote it, and this version can read it. */
        val isOwn: Boolean get() = isReadable && action == null && from == null && !isNote

        /** Only a person's own words can be said in another way, and the chat can go on only from where a turn began. */
        val canChange: Boolean get() = joins == null && action == null && from == null && !isNote
    }

    data class Words(
        override val id: String,
        override val at: Long,
        override val parent: String?,
        val text: String,
        /** `commentary` or `final_answer`, from an agent that says so. */
        val phase: String?,
        /** Several rows of one message have the same one. */
        val messageId: String?,
        /** The agent took it back, for example after a change of the model. */
        val isRetracted: Boolean,
        /** Bookkeeping that no chat shows. */
        val isQuiet: Boolean,
        val updatedAt: Long?,
        /** Codex asks the person about a plan with a message. */
        val isPlan: Boolean = false,
    ) : Entry

    data class Thought(
        override val id: String,
        override val at: Long,
        override val parent: String?,
        val text: String,
        /** The provider keeps the words to itself. */
        val isHidden: Boolean,
        val duration: Long?,
        val messageId: String?,
        val updatedAt: Long?,
    ) : Entry

    data class Call(
        override val id: String,
        override val at: Long,
        override val parent: String?,
        val callId: String,
        val nativeId: String?,
        val title: String,
        /** `read`, `edit`, `execute` and so on. The agent's part of the server may add new ones. */
        val kind: String?,
        val status: Status,
        val input: JsonObject,
        /** As it was sent, also if it is no object. */
        val rawInput: JsonElement?,
        val rawOutput: JsonElement?,
        val content: List<JsonObject>,
        /** Changes of one file have the same one. */
        val mergeKey: String?,
        val isQuiet: Boolean,
        val updatedAt: Long,
        val settledAt: Long?,
        /** A choice on the permission card, independent of what the tool did afterwards. */
        val permission: Step.Result.How? = null,
    ) : Entry {
        enum class Status { Running, Completed, Failed }
    }

    /** The mode of the chat changed. */
    data class Switch(
        override val id: String,
        override val at: Long,
        /** `phase`, `permission` or `tier`. */
        val axis: String,
        val from: String,
        val to: String,
        val isByPerson: Boolean,
    ) : Entry {
        override val parent: String? get() = null
    }

    /** Something went wrong, or a limit is near. The cards above the message field show it, never the chat. */
    data class Notice(
        override val id: String,
        override val at: Long,
        override val parent: String?,
        val code: String?,
        val message: String,
    ) : Entry

    /** Nothing that a chat shows, for example the record of a question that also has a [Call]. */
    data class Silent(
        override val id: String,
        override val at: Long,
        override val parent: String?,
    ) : Entry

    /** From a newer version, or broken. */
    data class Unknown(
        override val id: String,
        override val at: Long,
        override val parent: String?,
    ) : Entry

    /** What the server says about a turn. It lies on the message that began it. */
    data class Summary(
        val startedAt: Long?,
        val endedAt: Long?,
        /** `running`, `completed`, `failed` or `cancelled`. */
        val status: String?,
        val stopReason: String?,
        val agent: String?,
        val model: String?,
        val effort: String?,
        val usage: Usage?,
        val hasChanges: Boolean = false,
        val speed: PromptSpeed? = null,
    )

    data class Usage(
        val accountingVersion: Int?,
        val costKind: String?,
        val input: Long?,
        val output: Long?,
        val cacheRead: Long?,
        val cacheWrite: Long?,
        val cost: Double?,
    )
}
