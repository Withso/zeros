package build.zeros.core.asks

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.time.Instant

/** What an agent wants from the person. It stands above the message field until it is answered or over. */
public sealed interface Ask {
    /** Stays the same for as long as it waits, also after a reconnect. */
    public val id: String
    public val chatId: String
    public val agent: ServerValue<AgentId>?

    /** The run of the agent that waits. Null for what only the transcript holds. */
    public val executionId: String?
}

/** The agent wants to do something and needs a yes. */
public data class Approval(
    override val id: String,
    override val chatId: String,
    override val agent: ServerValue<AgentId>?,
    override val executionId: String?,
    /** The question in the server's own words, where it has some. */
    val title: String?,
    val action: Action,
    /** What comes with it, in the server's words, such as `Read · /etc`. */
    val extras: List<String>,
    /** Every way to say yes, and every no but [deny], in the server's order. */
    val choices: List<Choice>,
    val deny: Choice,
    /** It wants a deliberate answer: no is the safe one, and there is no lasting choice. */
    val isExplicit: Boolean,
    internal val chatCommand: String? = null,
) : Ask {
    public val once: Choice? get() = choices.find { it.isOnce }

    /** What also decides about later asks. */
    public val lasting: List<Choice> get() = choices.filter { it.lasts }

    public sealed interface Action {
        public data class Command(
            val command: String,
            /** What it is for, as the agent says it. */
            val reason: String?,
            val folder: String?,
        ) : Action

        public data class Changes(
            /** Empty while nobody said which ones. */
            val files: List<FileChange>,
            val reason: String?,
            /** With a yes the agent may write anywhere in this folder for the rest of its session. */
            val opensFolder: String?,
        ) : Action

        /** A tool of a connected service. */
        public data class Tool(
            val server: String?,
            val name: String?,
            /** Null where nobody said. */
            val canMakeChanges: Boolean?,
            /** Whom the service takes the agent for. */
            val account: String?,
            /** Where the service lives, for its logo. */
            val origin: String?,
            val values: List<Value>,
            /** More about it, in the server's words. */
            val about: String?,
        ) : Action

        public data class OutsideWrite(
            /** From the root of the computer where that can be told, else from the workspace. */
            val path: String,
            val command: String?,
            val reason: String?,
            val folder: String?,
        ) : Action

        public data class Network(
            val host: String,
            val protocol: String?,
            val command: String?,
            val reason: String?,
            val folder: String?,
        ) : Action

        public data class Other(
            /** The tool, as the agent calls it. */
            val name: String?,
            /** What is approved, in full. */
            val text: String?,
            val reason: String?,
            val values: List<Value>,
        ) : Action
    }

    /** One value a tool is called with. Anything but plain text is JSON. */
    public data class Value(
        val name: String,
        val value: String,
    )

    public data class Choice(
        /** Null for a no that the server takes without offering it. */
        val optionId: String?,
        /** The server's words for it. A choice that isn't once or a plain no means just what they say. */
        val name: String?,
        val kind: ServerValue<Kind>,
        /** It also decides about later asks. The workspace or this phone can remember it. */
        val lasts: Boolean,
        /** True only for a command this phone can match again within this chat. */
        val rememberedHere: Boolean = false,
    ) {
        public val isOnce: Boolean get() = kind == ServerValue.Known(Kind.Once)
    }

    @Serializable
    public enum class Kind {
        @SerialName("allow_once")
        Once,

        @SerialName("allow_always")
        Always,

        @SerialName("allow_always_project")
        Workspace,

        @SerialName("reject_once")
        Deny,

        @SerialName("reject_always")
        DenyAlways,
    }
}

/** The agent has a plan and starts only after a yes. */
public data class Plan(
    override val id: String,
    override val chatId: String,
    override val agent: ServerValue<AgentId>?,
    override val executionId: String?,
    /** Markdown. */
    val text: String,
    val source: Source,
    val canApprove: Boolean,
    /** A plain no. Saying what to change is always possible. */
    val canReject: Boolean,
) : Ask {
    /** The message that holds it. Null for a plan of Claude, which is no message. */
    public val messageId: String? get() = id.removePrefix(MESSAGE).takeIf { source == Source.Codex }

    internal companion object {
        const val MESSAGE = "plan:"
    }

    public enum class Source {
        /** Claude waits for the answer. */
        Live,

        /** Claude stopped waiting, or the workspace stopped. The plan was kept and can still be decided. */
        Parked,

        /** Codex wrote it and doesn't wait. The next message decides. */
        Codex,
    }
}

/** A command for one of the person's own computers, which only that computer or the Mac app can allow. */
public data class OnlyOnMac(
    override val id: String,
    override val chatId: String,
    override val agent: ServerValue<AgentId>?,
    override val executionId: String?,
    val command: String?,
    val reason: String?,
    /** The computer by its name. Null for the Mac the last message came from. */
    val computer: String?,
    /** The other cloud workspace it runs in, if it is one. */
    val workspace: String?,
    /** Nobody is asked after that. Until then the server doesn't say whether it still asks or the command runs. */
    val until: Instant,
) : Ask

/** Something this version can't show or answer. */
public data class Unknown(
    override val id: String,
    override val chatId: String,
    override val agent: ServerValue<AgentId>?,
    override val executionId: String?,
    /** What it is about, in the server's words. */
    val title: String?,
) : Ask
