package build.zeros.core.trouble

import build.zeros.core.chat.Transcript
import build.zeros.core.live.LiveState
import java.time.Instant

/** The agent lost its connection to the model and tries again by itself. */
public data class Reconnecting(
    /** By the clock of the cloud computer. */
    val since: Instant,
) {
    public companion object {
        /** Null when it is over, which nothing says: the agent just goes on. Without a [live] state it isn't known. */
        public fun of(
            transcript: Transcript,
            live: LiveState?,
        ): Reconnecting? {
            if (live != LiveState.Working) return null
            val last = transcript.messages.lastOrNull { !Row(it).isAside }
            if (last?.kind != "error_notice") return null
            val turn = TurnRecord.latest(transcript)?.takeUnless { it.hasEnded } ?: return null
            val retries = turn.notices.takeLastWhile { it.isRetry && !it.isPast }
            return retries.firstOrNull()?.takeIf { retries.last().id == last.id }?.let { Reconnecting(it.at) }
        }
    }
}
