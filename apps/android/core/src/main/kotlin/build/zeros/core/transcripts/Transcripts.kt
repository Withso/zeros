package build.zeros.core.transcripts

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.HistoryRequest
import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale
import kotlin.coroutines.CoroutineContext

/** Turns whole sessions into text to copy or share. Cancelling a call stops it at once. */
public class Transcripts internal constructor(
    private val client: CloudClient,
    private val clock: Clock,
    private val work: CoroutineContext = Dispatchers.Default,
    private val zone: () -> ZoneId = ZoneId::systemDefault,
    private val locale: () -> Locale = Locale::getDefault,
) {
    /**
     * What each person wrote and what the agent answered in the end. Only what [held] lacks is loaded, and nothing if it
     * is complete. [onProgress] can come on another thread. Throws [CloudFailure].
     */
    public suspend fun concise(
        chat: ChatAddress,
        title: String?,
        held: Transcript? = null,
        onProgress: (TranscriptProgress) -> Unit = {},
    ): TranscriptText = written(TranscriptKind.Concise, chat, title, held, onProgress)

    /** Everything that happened, otherwise as [concise]. */
    public suspend fun full(
        chat: ChatAddress,
        title: String?,
        held: Transcript? = null,
        onProgress: (TranscriptProgress) -> Unit = {},
    ): TranscriptText = written(TranscriptKind.Full, chat, title, held, onProgress)

    private suspend fun written(
        kind: TranscriptKind,
        chat: ChatAddress,
        title: String?,
        held: Transcript?,
        onProgress: (TranscriptProgress) -> Unit,
    ): TranscriptText =
        withContext(work) {
            val transcript = loaded(chat, held, onProgress)
            val rows = TranscriptWindow.of(transcript.messages) ?: transcript.messages
            val entries =
                rows.mapNotNull { row ->
                    ensureActive()
                    TranscriptRows.entry(row)
                }
            val workspace = chat.workspace
            val folder = "cloud://${workspace.organizationId}/${workspace.workspaceId}".lowercase()
            val document = TranscriptDocument(kind, TranscriptHead(title, folder, clock.instant()), clockTime())
            val written = document.write(entries)
            ensureActive()
            val isPartial = written.isCut || rows.size < transcript.messageCount
            TranscriptText(written.text, written.count, transcript.messageCount, isPartial)
        }

    /** At least as much of the end of the session as goes into the text, all in the state of one moment. */
    private suspend fun loaded(
        chat: ChatAddress,
        held: Transcript?,
        onProgress: (TranscriptProgress) -> Unit,
    ): Transcript {
        var start = held
        repeat(TRIES) {
            var transcript = start ?: newest(chat)
            start = null
            while (transcript != null) {
                currentCoroutineContext().ensureActive()
                onProgress(TranscriptProgress(transcript.messages.size, transcript.messageCount))
                if (transcript.isComplete || TranscriptWindow.of(transcript.messages) != null) return transcript
                transcript = longer(chat, transcript)
            }
        }
        // It changes faster than it can be read.
        throw CloudFailure(CloudFailure.Reason.Unreachable)
    }

    private suspend fun newest(chat: ChatAddress): Transcript? {
        val count = client.changes(chat, revision = 0).messageCount
        // There is room for what comes in the meantime.
        val from = maxOf(0, count - HistoryRequest.PAGE + ROOM)
        return Transcript.of(client.messages(chat, from until from + HistoryRequest.PAGE))
    }

    /** With the page before. Null if someone went back in the session, so it has to be read again. */
    private suspend fun longer(
        chat: ChatAddress,
        transcript: Transcript,
    ): Transcript? {
        val page = client.messages(chat, transcript.older ?: return transcript)
        val longer = transcript.with(page)
        return if (longer == null || page.revision == longer.revision) {
            longer
        } else {
            longer.with(client.changes(chat, longer.revision))
        }
    }

    /** With a plain space before "AM", as on the Mac. Newer systems put a narrow one there. */
    private fun clockTime(): (Long) -> String {
        val format = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale()).withZone(zone())
        return { format.format(Instant.ofEpochMilli(it)).replace('\u202F', ' ') }
    }

    private companion object {
        const val ROOM = 100
        const val TRIES = 3
    }
}

/** How much of the end of a very long session goes into its text. The Mac stops there too, so both texts are the same. */
internal object TranscriptWindow {
    private const val BLOCK = 1000
    private const val MOST_BLOCKS = 200
    private const val ENOUGH = 4_000_000L

    /** Whole blocks from the end until they are enough. Null if there are too few [messages] for that. */
    fun of(messages: List<Message>): List<Message>? {
        var length = 0L
        for (block in 1..minOf(messages.size / BLOCK, MOST_BLOCKS)) {
            val from = messages.size - block * BLOCK
            for (index in from until from + BLOCK) length += messages[index].payload.length
            if (length >= ENOUGH || block == MOST_BLOCKS) return messages.subList(from, messages.size)
        }
        return null
    }
}
