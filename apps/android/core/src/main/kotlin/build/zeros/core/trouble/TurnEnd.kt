package build.zeros.core.trouble

import build.zeros.core.ServerValue
import build.zeros.core.known
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.time.Instant

/** One message in the server's list. The list knows how a turn ended when the transcript doesn't. */
public data class TurnEnd(
    val messageId: String,
    val state: ServerValue<State>,
    /** It is [State.Cancelled] because the workspace didn't start, and nobody stopped it. */
    val startFailed: Boolean = false,
    /** Null when none was recorded, which means a Stop. */
    val cancelCause: ServerValue<CancelCause>? = null,
    /** An agent worked on it. The server says so only of a message that is [State.Failed]. */
    val begun: Boolean = false,
    /** Null for a message sent while the workspace went to sleep, because that one wakes it later by itself. */
    val acceptedAt: Instant? = null,
    val modelOverloaded: Boolean = false,
) {
    @Serializable
    public enum class State {
        @SerialName("queued")
        Queued,

        /** The machine has it, but no agent yet. */
        @SerialName("inboxed")
        Inboxed,

        @SerialName("dispatching")
        Dispatching,

        @SerialName("accepted")
        Accepted,

        @SerialName("completed")
        Completed,

        @SerialName("failed")
        Failed,

        @SerialName("cancelled")
        Cancelled,

        /** The machine went down or started again in the middle. */
        @SerialName("interrupted")
        Interrupted,
    }

    @Serializable
    public enum class CancelCause {
        /** A Stop, or someone stopped, restarted or archived the workspace. */
        @SerialName("user")
        Person,

        @SerialName("worker_silent")
        SilentMachine,

        @SerialName("idle_stop")
        Sleep,
    }

    internal val isWaiting: Boolean get() = state.known == State.Queued || state.known == State.Inboxed

    internal val isRunning: Boolean get() = state.known == State.Dispatching || state.known == State.Accepted
}

/** Who stopped a turn, for the line below it. The server doesn't say who or on which device. */
public enum class Stopped {
    /** This phone sent the Stop. */
    Here,

    Elsewhere,

    /** The transcript says that it was stopped, and the cause was not read yet. */
    Unknown,
    ;

    public companion object {
        /** Null for a turn that nobody stopped. [stoppedHere] are the turns this phone sent a Stop for. */
        public fun of(
            turn: TurnRecord,
            end: TurnEnd?,
            stoppedHere: Set<String>,
        ): Stopped? {
            val isCancelled = end?.state?.known == TurnEnd.State.Cancelled
            return when {
                !isCancelled && !turn.isStopped -> null
                isCancelled && !end.isStop -> null
                turn.id in stoppedHere -> Here
                isCancelled -> Elsewhere
                else -> Unknown
            }
        }
    }
}

/** A cause that this version doesn't know is no Stop, because a Stop has a name. */
internal val TurnEnd.isStop: Boolean
    get() =
        !startFailed && (cancelCause == null || cancelCause.known == TurnEnd.CancelCause.Person)
