package build.zeros.core.rooms

import build.zeros.core.home.Connection
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/** The small pill under the title of a session, which says one thing at a time. */
public sealed interface SessionNotice {
    /** Stays as long as it is true. The first one in this order is said. */
    public enum class Lasting : SessionNotice {
        /** What is saved can be read, and messages wait. */
        Offline,

        /** The agent goes on in the cloud, and the steps keep their last state. */
        Reconnecting,
        Updating,

        /** The server didn't answer, and the session is from the last time. */
        NotUpToDate,
        Archived,

        /** The person reads here and can't write. */
        ViewOnly,
    }

    /** Tells what just happened, for as long as [time]. */
    public sealed interface Passing : SessionNotice {
        public val time: Duration
    }

    /** It can be opened again from here. */
    public data class ChatClosed(
        val chatId: String,
        /** Null for the one that was on screen, which needs no name. */
        val name: String? = null,
    ) : Passing {
        override val time: Duration get() = 6.seconds
    }

    public data object Copied : Passing {
        override val time: Duration get() = 2.seconds
    }

    /** Android hands over only so much text at once. */
    public data object TooLong : Passing {
        override val time: Duration get() = 4.seconds
    }

    /** The words of the whole session couldn't be read, so nothing was copied or shared. */
    public data object NotLoaded : Passing {
        override val time: Duration get() = 4.seconds
    }

    /** No session took the job, so nobody works on it. */
    public data object NotGiven : Passing {
        override val time: Duration get() = 4.seconds
    }

    public companion object {
        /** What was just done comes first, because it is gone in a moment. */
        public fun of(
            passing: Passing?,
            connection: Connection,
            /** The last read of the session failed. */
            isMissed: Boolean,
            /** Null while nothing is known of the workspace. */
            rights: SessionRights?,
            /** Without a session on screen, the screen itself says why nothing is there. */
            hasSession: Boolean = true,
        ): SessionNotice? =
            when {
                passing != null -> passing
                hasSession && connection == Connection.Offline -> Lasting.Offline
                hasSession && connection == Connection.Updating -> Lasting.Updating
                hasSession && connection == Connection.Reconnecting -> Lasting.Reconnecting
                hasSession && isMissed -> Lasting.NotUpToDate
                rights?.isArchived == true -> Lasting.Archived
                rights?.isViewOnly == true -> Lasting.ViewOnly
                else -> null
            }
    }
}

/** What was just done, until its time is over. It runs on the one thread of [scope]. */
public class SessionNotices(
    private val scope: CoroutineScope,
    /** For a phone whose owner needs longer to read and to tap. */
    private val time: (SessionNotice.Passing) -> Duration = { it.time },
) {
    private val mutablePassing = MutableStateFlow<SessionNotice.Passing?>(null)
    public val passing: StateFlow<SessionNotice.Passing?> = mutablePassing.asStateFlow()
    private var ending: Job? = null

    public fun say(notice: SessionNotice.Passing) {
        scope.launch {
            ending?.cancel()
            mutablePassing.value = notice
            ending =
                scope.launch {
                    delay(time(notice))
                    mutablePassing.value = null
                }
        }
    }

    /** It was undone. Whatever was said since stays. */
    public fun end(notice: SessionNotice.Passing) {
        scope.launch {
            if (passing.value != notice) return@launch
            ending?.cancel()
            mutablePassing.value = null
        }
    }
}
