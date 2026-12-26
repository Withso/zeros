package build.zeros.core.trouble

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.time.Instant

/** What went wrong in a chat, for the card above the field. */
public sealed interface Trouble {
    /** What really helps, the most useful first. Empty where nothing on the phone does. */
    public val actions: List<Action>

    public enum class Action {
        /** Sends the message of the turn once more, as a new one and with the settings that the chat has now. */
        TryAgain,

        /** Sends "Continue". */
        Continue,

        /** Then the message goes once more, as with [TryAgain]. */
        ChooseModel,

        /** Makes room, and then the message goes once more. It needs the workspace awake. */
        Compact,

        /** Opens the sign-in page of the tool. */
        SignIn,

        /** The workspace's `start`. */
        Start,

        /** The workspace's `recover`. */
        Recover,

        Show,
        NewChat,
        Dismiss,
    }

    /** About the turn of one message, so the next message ends it. */
    public sealed interface OfTurn : Trouble {
        public val turnId: String
    }

    /** It stays until the person puts it away. */
    public sealed interface Dismissible : Trouble {
        /** Goes into [TroubleFacts.dismissed]. The same trouble at a later time has another one. */
        public val key: String
    }

    /** The agent stopped, and nothing more precise is known. */
    public data class StoppedWorking(
        override val turnId: String,
        /** What the agent or the server said about it. Null when that is no more than the title. */
        val words: String?,
        override val actions: List<Action>,
    ) : OfTurn

    /** No agent ever got the message. */
    public data class NotDelivered(
        override val turnId: String,
        override val actions: List<Action>,
    ) : OfTurn

    public data class UsageLimit(
        override val turnId: String,
        /** The actions help from then on. Null when the server doesn't know it, as with Claude and Codex. */
        val until: Instant?,
        override val actions: List<Action>,
    ) : OfTurn

    public data class SignedOut(
        override val turnId: String,
        val agent: ServerValue<AgentId>?,
        /** Null as long as the workspace isn't known. */
        val login: Login?,
        /** The login is there, but its provider wants to check the account first. */
        val needsVerification: Boolean,
        /** [Action.TryAgain] once the server has a login again. The phone can't sign in to an agent. */
        override val actions: List<Action>,
    ) : OfTurn

    /** An agent always runs on the login of the workspace's creator. */
    public enum class Login {
        /** This account is the creator. */
        Own,
        Creators,
    }

    public data class ModelUnavailable(
        override val turnId: String,
        /** Null when the turn doesn't name it. It is the chat's model then. */
        val model: String?,
        override val actions: List<Action>,
    ) : OfTurn

    public data class TooLong(
        override val turnId: String,
        /** False with Cursor and where several people can write, because the server refuses it there. */
        val canCompact: Boolean,
        override val actions: List<Action>,
    ) : OfTurn

    public data class CutOff(
        override val turnId: String,
        override val actions: List<Action>,
    ) : OfTurn

    public data class FellAsleep(
        override val turnId: String,
        override val actions: List<Action>,
    ) : OfTurn

    public data class StoppedAnswering(
        override val turnId: String,
        override val actions: List<Action>,
    ) : OfTurn

    /** The agent lost its memory of this chat, so every message here fails. */
    public data class ChatLost(
        override val turnId: String,
        override val actions: List<Action>,
    ) : OfTurn

    /** Nobody may start the agent until an admin names a new creator. */
    public data class CreatorMissing(
        override val turnId: String,
        override val actions: List<Action>,
    ) : OfTurn

    public data class DidNotStart(
        /** False when only a new workspace helps. */
        val canRecover: Boolean,
        /** The message to send once more when the workspace runs. Null if none ended: one that waits goes by itself. */
        val unsentId: String?,
        override val actions: List<Action>,
    ) : Trouble

    public data class ToolSignIn(
        /** The entry in Customize. */
        val serverId: String,
        val tool: String?,
        /** The agent waits up to 15 minutes and then goes on by itself, with the tool or without it. */
        val isWaiting: Boolean,
        override val key: String,
        override val actions: List<Action>,
    ) : Dismissible

    /** The next message ends it too, if the time of the failure is known. */
    public data class SetupFailed(
        override val key: String,
        override val actions: List<Action>,
    ) : Dismissible

    /** [Action.Dismiss] is also for the server, which then forgets it on every device. */
    public data class WorkLost(
        val restored: ServerValue<LostWork.Restored>,
        /** What was not pushed before this is gone, or with [LostWork.Restored.Earlier] what came between. */
        val stoppedAt: Instant?,
        override val key: String,
        override val actions: List<Action>,
    ) : Dismissible

    public data object CloudIsOff : Trouble {
        override val actions: List<Action> get() = emptyList()
    }
}

/** `lostWork` of a workspace. The server tells only its creator. */
@Serializable
public data class LostWork(
    val restored: ServerValue<Restored>,
    val stoppedAt: String?,
) {
    @Serializable
    public enum class Restored {
        /** It was made again from GitHub. */
        @SerialName("none")
        Nothing,

        /** It came back from an older backup. */
        @SerialName("earlier")
        Earlier,
    }
}
