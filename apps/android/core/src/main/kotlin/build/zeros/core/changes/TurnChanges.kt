package build.zeros.core.changes

import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.known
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
    return TurnChanges(chatId, messageId, summary.files.map { it.changedFile() }.inOrder())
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
