package build.zeros.core.rooms

import build.zeros.core.AgentId
import build.zeros.core.CloudFailure
import build.zeros.core.ServerValue
import build.zeros.core.composer.AgentChoice
import build.zeros.core.home.folded
import build.zeros.core.live.LiveState
import build.zeros.core.send.PromptSpeed
import java.time.Instant

private val SPACES = Regex("\\s+")

/** What a session is at, in the signs of Home. */
public enum class RoomState {
    Working,
    NeedsYou,

    /** Its agent finished while nobody looked. Only this phone knows that. */
    Done,
    Read,
    ;

    internal companion object {
        fun of(
            live: LiveState?,
            isUnread: Boolean,
        ): RoomState =
            when (live) {
                LiveState.Waiting -> NeedsYou
                LiveState.Queued, LiveState.Working, LiveState.Stopping -> Working
                LiveState.Idle, LiveState.Failed, null -> if (isUnread) Done else Read
            }
    }
}

/** One session of a workspace, as its lists show it. */
public data class Room(
    val id: String,
    /** Null until someone or something named it. */
    val title: String?,
    /** What was said last, or what its agent does right now. Null while that isn't read, or without any. */
    val line: String? = null,
    /** Its last activity, as far as this phone knows. */
    val at: Instant? = null,
    val state: RoomState = RoomState.Read,
    val isClosed: Boolean = false,
    val agent: ServerValue<AgentId>? = null,
    /** What its agent ran with last. Null for one that never ran. */
    val last: AgentChoice? = null,
    /** It exists only on this phone, because nothing was sent in it yet. */
    val isNew: Boolean = false,
    val closedAt: Instant? = null,
    val recordedAt: Long? = null,
    val recordedSpeed: PromptSpeed? = null,
) {
    /** Its agent has something to do still, so closing it ends that. */
    val isAtWork: Boolean get() = state == RoomState.Working || state == RoomState.NeedsYou
}

/** What the person may do with the sessions of the workspace. */
public data class RoomRights(
    val canStart: Boolean = false,
    /** Rename, close, reopen and mark as unread. */
    val canEdit: Boolean = false,
)

/** A session that was closed just now. */
public data class ClosedRoom(
    val id: String,
    /** Null for the session that was on screen, which needs no name. So it is for one that has none. */
    val name: String?,
)

public enum class RoomEdit { Rename, Close, Reopen }

/** A change that the server didn't take, so it was put back. */
public data class RoomRefusal(
    val edit: RoomEdit,
    val roomId: String,
    val failure: CloudFailure,
)

/** What to show beside the name of the workspace. */
public enum class RoomsMark { NeedsYou, Working }

/** Whether the server answered as if there were no such workspace. */
internal val CloudFailure.isEnd: Boolean
    get() = reason == CloudFailure.Reason.Refused && status in ENDED

private const val FORBIDDEN = 403
private const val NOT_FOUND = 404
private val ENDED = setOf(FORBIDDEN, NOT_FOUND)

/** What the server answers from now on when it is asked for the workspace. */
internal fun goneWorkspace(): CloudFailure = CloudFailure(CloudFailure.Reason.Refused, NOT_FOUND)

/** The sessions of one workspace. */
public data class RoomsState(
    /** The ones that work first, then the one that was active last. Null while nothing is known, which is never none. */
    val open: List<Room>? = null,
    /** The one that was active last is the first. */
    val closed: List<Room> = emptyList(),
    /** The one on screen. It can be a closed one, or one that no list has yet. */
    val current: Room? = null,
    val rights: RoomRights = RoomRights(),
    /** When the server gave the list. */
    val readAt: Instant? = null,
    val isLoading: Boolean = false,
    /** Why the last read brought nothing new. */
    val failure: CloudFailure? = null,
    /** Closing this one ends what its agent does, or deletes [unsent] messages, so the person is asked first. */
    val question: Room? = null,
    /** How many messages of [question] only this phone has. 0 when it is asked for its agent. */
    val unsent: Int = 0,
    val justClosed: ClosedRoom? = null,
    val refusal: RoomRefusal? = null,
) {
    /** The last read failed: what is here is from an earlier one. */
    val isMissed: Boolean get() = failure != null

    /** The workspace was deleted, or the person may not see it any more. */
    val isGone: Boolean get() = failure?.isEnd == true

    /** Someone who waits for an answer counts more than an agent at work. */
    val mark: RoomsMark?
        get() {
            val states = open.orEmpty().map { it.state }
            return when {
                RoomState.NeedsYou in states -> RoomsMark.NeedsYou
                RoomState.Working in states -> RoomsMark.Working
                else -> null
            }
        }

    /**
     * What fits in a menu: the current one, the ones that need the person, and then the first ones. All others are one
     * tap further.
     */
    public fun menu(size: Int = MENU): List<Room> {
        val all =
            open.orEmpty().let { open ->
                open +
                    listOfNotNull(current).filter { now -> open.none { it.id == now.id } }
            }
        val first = all.filter { it.id == current?.id || it.state == RoomState.NeedsYou }
        val shown = (first + all).distinctBy { it.id }.take(size).mapTo(HashSet()) { it.id }
        return all.filter { it.id in shown }
    }

    public fun room(id: String): Room? =
        current?.takeIf { it.id == id } ?: open?.firstOrNull { it.id == id } ?: closed.firstOrNull { it.id == id }

    /** The open and the closed ones whose name has all [words] in it. */
    public fun named(words: String): List<Room> {
        val parts = words.folded().split(SPACES).filter { it.isNotEmpty() }
        if (parts.isEmpty()) return emptyList()
        return (open.orEmpty() + closed).filter { room ->
            val name = room.title?.folded()
            name != null && parts.all { it in name }
        }
    }

    public companion object {
        public const val MENU: Int = 8
    }
}
