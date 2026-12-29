package build.zeros.core.transcripts

import build.zeros.core.CloudFailure
import build.zeros.core.chat.Chat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** What the person wants a session for. */
public enum class TranscriptUse { CopyConcise, CopyFull, Share }

/** What came of reading a session for the person. */
public class ReadTranscript internal constructor(
    public val use: TranscriptUse,
    /** The name of the session, as it was asked for. */
    public val title: String?,
    /** Null if it couldn't be read. */
    public val text: TranscriptText?,
)

/**
 * The one session that the person wants to copy or share. Reading all of it can take a while, and only a screen can copy
 * and share, so what was read waits for one. By then that can be another one, because the phone was turned. It runs on the
 * one thread of [scope].
 */
public class TranscriptRequest internal constructor(
    private val transcripts: Transcripts,
    private val scope: CoroutineScope,
) {
    private val mutableRead = MutableStateFlow<ReadTranscript?>(null)

    /** Until a screen takes it with [forget]. */
    public val read: StateFlow<ReadTranscript?> = mutableRead.asStateFlow()
    private var reading: Job? = null

    /** Whoever asks again means the last one. */
    public fun ask(
        chat: Chat,
        title: String?,
        use: TranscriptUse,
    ) {
        forget()
        reading =
            scope.launch {
                val held = chat.state.value.transcript
                val text =
                    try {
                        if (use == TranscriptUse.CopyFull) {
                            transcripts.full(chat.address, title, held)
                        } else {
                            transcripts.concise(chat.address, title, held)
                        }
                    } catch (_: CloudFailure) {
                        null
                    }
                mutableRead.value = ReadTranscript(use, title, text)
            }
    }

    /** A screen has it, or nobody wants it any more. */
    public fun forget() {
        reading?.cancel()
        mutableRead.value = null
    }
}
