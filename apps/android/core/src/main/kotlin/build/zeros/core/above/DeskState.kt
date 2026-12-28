package build.zeros.core.above

import build.zeros.core.asks.AsksState
import build.zeros.core.asks.FollowUp
import build.zeros.core.asks.PlanResult
import build.zeros.core.send.SendOptions
import build.zeros.core.send.SendState
import build.zeros.core.transcripts.Handoff
import build.zeros.core.trouble.Reconnecting
import build.zeros.core.trouble.Stopped
import build.zeros.core.trouble.Trouble

/** Everything a screen shows about one session besides what was said in it. */
public data class DeskState(
    val asks: AsksState = AsksState(),
    val planResults: Map<String, PlanResult> = emptyMap(),
    /** Without the answer to a plan that is among [asks], because its card tells how far that is. */
    val send: SendState = SendState(),
    /** Null while it isn't certain that there is one. */
    val trouble: Trouble? = null,
    val reconnecting: Reconnecting? = null,
    /** Who stopped a turn, by the message that began it. A turn that nobody stopped is missing. */
    val stopped: Map<String, Stopped> = emptyMap(),
    val isCloudOff: Boolean = false,
    /** What [ChatDesk.act] is at. Nothing else can be tapped until it is done, and [trouble] can go before that. */
    val doing: Trouble.Action? = null,
)

/** What the screen has to do itself. Each comes once, and waits while no screen listens. */
public sealed interface DeskEvent {
    /** To choose a model, show the log or open a new session. A model wants [Trouble.Action.TryAgain] then. */
    public data class Asked(
        val trouble: Trouble,
        val action: Trouble.Action,
    ) : DeskEvent

    /** A session in the same workspace with the plan as a file. It may do everything, as after a yes. */
    public data class NewChat(
        val content: FollowUp.NewChat,
        /** As the session of the plan runs. Null when nobody knows. */
        val options: SendOptions?,
    ) : DeskEvent {
        /** Without the content, which is the person's. */
        override fun toString(): String = "NewChat ${content.askId}"
    }

    /** Where the person signs in to a tool. */
    public data class OpenPage(
        val address: String,
    ) : DeskEvent {
        /** Without the address, which lets one sign in. */
        override fun toString(): String = "OpenPage"
    }

    /** It didn't work, so [trouble] stays. */
    public data class NotDone(
        val trouble: Trouble,
        val action: Trouble.Action,
    ) : DeskEvent

    /** Words of the person that couldn't be sent from here. The message field takes them. */
    public data class Returned(
        val text: String,
        /** Files belong to it that only the person can add again. */
        val hadFiles: Boolean,
        val handoff: Handoff? = null,
    ) : DeskEvent {
        /** Without the content, which is the person's. */
        override fun toString(): String = "Returned"
    }
}
