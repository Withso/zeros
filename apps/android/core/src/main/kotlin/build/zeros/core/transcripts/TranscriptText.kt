package build.zeros.core.transcripts

/** A session as text, in the words and the form that the Mac copies. */
public class TranscriptText internal constructor(
    public val text: String,
    /** How many messages of a full transcript, or turns of a concise one, are in [text]. */
    public val count: Int,
    /** How many messages the session has. With 0 there is nothing yet, while [count] can be 0 for other reasons. */
    public val messageCount: Int,
    /** Only the newest part is in [text], because the whole session is too much. */
    public val isPartial: Boolean,
) {
    /**
     * Whether Android's clipboard surely takes [text]. Anything longer has to be shared as a file. The system hands the
     * clipboard over in one piece of at most 1 MB, which it shares with everything else that the app does at the moment.
     */
    public val fitsClipboard: Boolean
        get() = text.length <= CLIPBOARD_BYTES / 2 && text.encodeToByteArray().size <= CLIPBOARD_BYTES

    private companion object {
        const val CLIPBOARD_BYTES = 512 * 1024
    }
}

/** How many messages of a session are here, of all that it has. A very long one isn't read to its beginning. */
public data class TranscriptProgress(
    val read: Int,
    val all: Int,
)
