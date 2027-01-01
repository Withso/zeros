package build.zeros.core.changes

import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.known
import build.zeros.core.turns.Box
import build.zeros.core.turns.ChangedLine
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** What an agent changed between one message of the person and its last word on it. */
public data class TurnChanges(
    val chatId: String,
    /** The message that began the turn. */
    val turnId: String,
    val files: ChangedFiles,
)

/**
 * What the turn changed that the message [messageId] began. The server writes it into the [payload] of that message when
 * the turn ends, so it can be read while the workspace sleeps. Null while the agent works, and if nothing changed.
 */
public fun turnChanges(
    chatId: String,
    messageId: String,
    payload: String,
): TurnChanges? {
    val summary =
        try {
            WireJson.decodeFromString<TurnOpeningPayload>(payload).turnSummary
        } catch (_: IllegalArgumentException) {
            // A message that this version can't read has no changes to show either.
            null
        }
    if (summary == null || summary.status?.known == TurnStatus.Running || summary.files.isNullOrEmpty()) return null
    return TurnChanges(
        chatId,
        messageId,
        summary.files
            .map {
                it.changedFile(inTurn = true)
            }.inOrder(requireAllCounts = true),
    )
}

@Serializable
private class TurnOpeningPayload(
    val turnSummary: TurnSummary?,
)

@Serializable
private class TurnSummary(
    val status: ServerValue<TurnStatus>?,
    val files: List<WireFile>?,
)

@Serializable
private enum class TurnStatus {
    @SerialName("running")
    Running,

    @SerialName("completed")
    Completed,

    @SerialName("failed")
    Failed,

    @SerialName("cancelled")
    Cancelled,
}

/** A step is a historical patch. The current checkout may already contain another edit to this file. */
public fun Box.Change.content(): FileContent.Lines {
    val rows = FileRows(maxRows = recorded.size, maxColumns = Int.MAX_VALUE)
    for ((index, line) in recorded.withIndex()) {
        val kind =
            when (line.kind) {
                ChangedLine.Kind.Added -> LineKind.Added
                ChangedLine.Kind.Removed -> LineKind.Removed
                ChangedLine.Kind.Same -> LineKind.Same
                ChangedLine.Kind.Gap -> null
            }
        if (kind == null) {
            val before = recorded.getOrNull(index - 1)?.number
            val after = recorded.getOrNull(index + 1)?.number
            if (before == null || after == null) {
                rows.add(FileRow.Gap(0))
            } else if (after - before > 1) {
                rows.add(FileRow.Gap(after - before - 1))
            }
        } else {
            rows.line(kind, line.number ?: 0, line.text, 0, line.text.length)
        }
    }
    return rows.content(isCut)
}
