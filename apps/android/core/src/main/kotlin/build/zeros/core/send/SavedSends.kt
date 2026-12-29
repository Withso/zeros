package build.zeros.core.send

import build.zeros.core.Placement
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.Draft
import build.zeros.core.transcripts.Handoff
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import java.io.IOException

/** The messages of one session that are on their way, as text. */
public class SavedSendQueue(
    /** Everything but the messages. */
    public val head: String,
    public val messages: Map<String, String>,
    private val draft: String? = null,
) {
    /** The draft can have saved the revision even when the queue failed to persist the edit hold. */
    internal val editedId: String?
        get() = draft?.let { decoded(Draft.serializer(), it)?.revision }?.takeUnless { it.isInSession }?.id
}

/** What differs from the copy before. */
public class SendQueueChange(
    /** Null when nothing is left to keep. */
    public val head: String?,
    public val messages: Map<String, String>,
    public val gone: Set<String>,
    /** Removing the queue row and inserting its new draft must commit together. */
    public val moved: NewDraft? = null,
    /** A normal Send replaces the source field, including an empty remainder. */
    public val submitted: SubmittedDraft? = null,
    public val schedule: Boolean = false,
)

public class SubmittedDraft(
    public val rest: String?,
    /** A file may finish after the person has stopped this turn. */
    public val stopNumber: Int? = null,
)

public class NewDraft(
    public val chatId: String,
    public val onStored: () -> Unit = {},
    read: () -> String?,
) {
    public constructor(chatId: String, text: String) : this(chatId, read = { text })

    public val text: String? by lazy(read)
}

/**
 * Keeps every message from before it leaves until its turn is over. Unlike the other things an account saves, this one
 * says so when it fails, because a message must never be lost.
 */
public interface SavedSends {
    /** Leaving the organization ends foreground delivery even if the queue itself didn't change. */
    public suspend fun leaving(
        account: AccountKey,
        organizationId: String,
    ) {}

    /** Null if there is nothing. Throws [java.io.IOException] if it can't be read now. */
    public suspend fun sendQueue(
        account: AccountKey,
        chat: ChatAddress,
    ): SavedSendQueue?

    /** Returns once all of it is on the disk. False if nothing was saved. */
    public suspend fun save(
        account: AccountKey,
        chat: ChatAddress,
        change: SendQueueChange,
    ): Boolean

    /**
     * Where something waits, so it goes on after the app was closed. Throws [java.io.IOException] if it can't be read
     * now.
     */
    public suspend fun chatsWithSends(
        account: AccountKey,
        organizationId: String,
    ): List<ChatAddress>

    /** Each message of the account, wherever it goes. Throws [java.io.IOException] if they can't be read now. */
    public suspend fun messages(account: AccountKey): List<String>

    /** All of a workspace that this account can't see any more. */
    public suspend fun eraseSends(
        account: AccountKey,
        placement: Placement,
        workspaceId: String,
    )
}

@Serializable
private class Head(
    val order: List<String>,
    val isPaused: Boolean,
    val stop: PendingStop?,
    val stoppedTurns: List<String>,
    val readFrom: Long,
    val goesOn: Boolean? = null,
    val editing: String? = null,
    val handoff: Handoff? = null,
    val localRetry: LocalRetry? = null,
    val finishedIds: Set<String> = emptySet(),
    val sentNames: Map<String, String> = emptyMap(),
    val finishedSpeeds: Map<String, PromptSpeed> = emptyMap(),
    val lastAcceptedSpeed: PromptSpeed? = null,
    val acceptedAt: Long? = null,
    val pausedCount: String? = null,
)

/** What [account] still has to send. Null while that isn't known. */
public suspend fun SavedSends.unsent(account: AccountKey): List<MessageContent>? =
    try {
        messages(account).map { (decoded(QueuedMessage.serializer(), it) ?: return null).content }
    } catch (_: IOException) {
        null
    }

/** What this version can't read stays saved as it is. */
internal fun SavedSendQueue.queue(): SendQueue {
    val head = decoded(Head.serializer(), head) ?: Head(messages.keys.toList(), true, null, emptyList(), 0)
    val readable =
        messages
            .mapNotNull { (id, text) ->
                decoded(QueuedMessage.serializer(), text)?.takeIf { it.id == id }?.let { id to it.checked }
            }.toMap()
    return SendQueue(
        // The order can only lack a message if both were saved by different versions.
        messages = (head.order + messages.keys).distinct().mapNotNull { readable[it] },
        isPaused = head.isPaused,
        pausedCount = head.pausedCount,
        stop = head.stop,
        stoppedTurns = head.stoppedTurns,
        readFrom = head.readFrom,
        goesOn = head.goesOn,
        editing = head.editing,
        handoff = head.handoff,
        localRetry = head.localRetry,
        finishedIds = head.finishedIds,
        sentNames =
            head.sentNames
                .mapNotNull { (id, value) ->
                    decoded(SentNames.serializer(), value)?.let { id to it }
                }.toMap(),
        finishedSpeeds = head.finishedSpeeds,
        lastAcceptedSpeed = head.lastAcceptedSpeed,
        acceptedAt = head.acceptedAt,
        unreadable = messages.keys - readable.keys,
    )
}

/** Without its receipt only the server can say what became of it. */
private val QueuedMessage.checked: QueuedMessage
    get() =
        if (state == QueuedMessage.State.Delivered &&
            receipt == null
        ) {
            copy(state = QueuedMessage.State.Unsure)
        } else {
            this
        }

private fun <T> decoded(
    serializer: KSerializer<T>,
    text: String,
): T? =
    try {
        WireJson.decodeFromString(serializer, text)
    } catch (_: IllegalArgumentException) {
        null
    }

/** What has to be written after [last]. */
internal fun SendQueue.changeFrom(
    last: SendQueue,
    moved: NewDraft? = null,
    submitted: SubmittedDraft? = null,
): SendQueueChange {
    val before = last.messages.associateBy { it.id }
    val order = messages.map { it.id }
    val head =
        Head(
            order,
            isPaused,
            stop,
            stoppedTurns,
            readFrom,
            goesOn,
            editing,
            handoff,
            localRetry,
            finishedIds,
            sentNames.mapValues { it.value.encoded },
            finishedSpeeds,
            lastAcceptedSpeed,
            acceptedAt,
            pausedCount,
        )
    return SendQueueChange(
        schedule = needsDelivery && !last.needsDelivery,
        head = WireJson.encodeToString(head).takeUnless { this == SendQueue() },
        messages =
            messages.filter { it != before[it.id] }.associate { it.id to WireJson.encodeToString(it) },
        gone = before.keys - messages.mapTo(mutableSetOf()) { it.id },
        moved = moved,
        submitted = submitted,
    )
}

/** A delivered turn only needs background time while another message waits behind it. */
internal val SendQueue.needsDelivery: Boolean
    get() =
        messages.any {
            (it.continueTurn == null || it.notBefore == null) &&
                (it.state == QueuedMessage.State.Unsure || it.state == QueuedMessage.State.Sending)
        } ||
            (
                next(isBusy = false) != null || (
                    !isPaused && (delivered.isNotEmpty() || stop != null) &&
                        waiting.any { it.state == QueuedMessage.State.Waiting && it.id != editing }
                )
            )

public suspend fun SavedSends.needsDelivery(
    account: AccountKey,
    organizationId: String,
): Boolean =
    chatsWithSends(account, organizationId).any { chat ->
        chat.workspace.placement == Placement.Cloud && chat.workspace.organizationId.equals(organizationId, true) &&
            sendQueue(account, chat)?.queue()?.needsDelivery == true
    }
