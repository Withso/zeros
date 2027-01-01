package build.zeros.composer.share

import android.content.Intent
import build.zeros.composer.intake.ShareTarget
import build.zeros.composer.intake.Shared
import build.zeros.core.Placement
import build.zeros.core.WorkspaceAddress
import build.zeros.core.chat.ChatAddress

/** The chat as it stands in Android's share window, which gives [Shared.chat] back for a tap on it. */
public fun ChatAddress.shareTarget(name: String): ShareTarget = ShareTarget(shareId, name)

/**
 * The chat that was tapped in Android's share window. Any app can name one here, so look for it among the chats of the
 * person before it is opened. Null if there is none, and the person has yet to choose.
 */
public val Shared.address: ChatAddress? get() = address(chat)

/**
 * The chat that a tap on it in the menu of the app's icon opens. Only Android 12 has it there. The same holds for it as
 * for [Shared.address].
 */
public fun chosenChat(intent: Intent): ChatAddress? =
    try {
        if (intent.action == Intent.ACTION_MAIN) address(intent.getStringExtra(Intent.EXTRA_SHORTCUT_ID)) else null
    } catch (_: RuntimeException) {
        // Any app can put something into it that nobody else can read.
        null
    }

internal fun address(shareId: String?): ChatAddress? {
    val parts = shareId.orEmpty().split('/', limit = PARTS)
    val placement = Placement.entries.find { it.wireName == parts.first() }
    if (placement == null || parts.size < PARTS || parts.any { it.isEmpty() }) return null
    return ChatAddress(WorkspaceAddress(placement, parts[1], parts[2]), parts[3])
}

/** No other chat has the same. Android keeps it, so it stays as it is. */
internal val ChatAddress.shareId: String
    get() = with(workspace) { listOf(placement.wireName, organizationId, workspaceId, chatId) }.joinToString("/")

private const val PARTS = 4
