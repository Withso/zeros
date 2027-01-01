package build.zeros.composer.intake

import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import androidx.annotation.DrawableRes
import build.zeros.composer.R
import build.zeros.composer.share.address
import build.zeros.core.WorkspaceAddress

/** A chat as it stands in Android's share window. */
public data class ShareTarget(
    val chat: String,
    val name: String,
)

/**
 * Puts the last chats on top of Android's share window. Their names are kept by Android until they are taken away. It
 * shows them only for an app whose first screen names `composer_share_targets` in the manifest. They stand at a long
 * press on the app's icon, too: whatever is left out there isn't in the share window either.
 */
public class ShareTargets(
    context: Context,
    @param:DrawableRes private val icon: Int = R.drawable.ic_composer_share,
) {
    private val context = context.applicationContext
    private val shortcuts = context.getSystemService(ShortcutManager::class.java)

    public fun show(
        chats: List<ShareTarget>,
        canCreate: Boolean = false,
        writable: Set<WorkspaceAddress>? = null,
    ) {
        val targets =
            if (canCreate) {
                listOf(ShareTarget(NEW_SESSION, context.getString(R.string.composer_share_new_session))) + chats.take(3)
            } else {
                chats
            }
        val shown = targets.take(minOf(MOST, shortcuts.maxShortcutCountPerActivity))
        val gone = shortcuts.getShortcuts(ShortcutManager.FLAG_MATCH_DYNAMIC or ShortcutManager.FLAG_MATCH_CACHED)
        // A pin can outlast the recent list, but not the right to use its workspace.
        if (shown.isEmpty() || writable != null) {
            blankPinned { id ->
                shown.isEmpty() || (id != NEW_SESSION && address(id)?.workspace !in writable.orEmpty())
            }
        }
        shortcuts.removeLongLivedShortcuts(gone.map { it.id } - shown.map { it.chat }.toSet())
        // One that was pinned before a sign-out is off since then.
        shortcuts.enableShortcuts(shown.map { it.chat })
        shortcuts.dynamicShortcuts = shown.mapIndexed(::shortcut)
    }

    /** No app can take away what the person pinned, and Android goes on to show its name. So it gets that of the app. */
    private fun blankPinned(gone: (String) -> Boolean) {
        val pinned =
            shortcuts
                .getShortcuts(ShortcutManager.FLAG_MATCH_PINNED)
                .filter { it.isEnabled && gone(it.id) }
                .map { it.id }
        if (pinned.isEmpty()) return
        shortcuts.updateShortcuts(pinned.map { shortcut(0, ShareTarget(it, "")) })
        shortcuts.disableShortcuts(pinned)
    }

    /** The person sent something to this [chat], which helps Android to choose the order. */
    public fun sent(chat: String): Unit = shortcuts.reportShortcutUsed(chat)

    private fun shortcut(
        rank: Int,
        target: ShareTarget,
    ): ShortcutInfo {
        val open =
            context.packageManager
                .getLaunchIntentForPackage(context.packageName)
                ?.putExtra(Intent.EXTRA_SHORTCUT_ID, target.chat)
                // Without these, an app that runs already only comes forward and never hears of the chat.
                ?.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val create = target.chat == NEW_SESSION
        return ShortcutInfo
            .Builder(context, target.chat)
            .setShortLabel(target.name.ifBlank { context.applicationInfo.loadLabel(context.packageManager) })
            .setIcon(Icon.createWithResource(context, if (create) R.drawable.ic_composer_new_session else icon))
            .apply { if (!create) setCategories(setOf(CATEGORY)) }
            .setIntent(open ?: Intent(Intent.ACTION_MAIN))
            .setLongLived(!create)
            .setRank(rank)
            .build()
    }

    public companion object {
        public const val NEW_SESSION: String = "new-session"

        /** As many as Android shows. */
        private const val MOST = 8

        /** Also in `composer_share_targets`. */
        private const val CATEGORY = "build.zeros.composer.CHAT"
    }
}
