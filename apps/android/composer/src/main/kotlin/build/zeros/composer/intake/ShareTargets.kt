package build.zeros.composer.intake

import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import androidx.annotation.DrawableRes
import build.zeros.composer.R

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

    /** The newest first. An empty list takes all of them away with their names, for signing out. */
    public fun show(chats: List<ShareTarget>) {
        val shown = chats.take(minOf(MOST, shortcuts.maxShortcutCountPerActivity))
        val gone = shortcuts.getShortcuts(ShortcutManager.FLAG_MATCH_DYNAMIC or ShortcutManager.FLAG_MATCH_CACHED)
        shortcuts.removeLongLivedShortcuts(gone.map { it.id } - shown.map { it.chat }.toSet())
        // One that was pinned before a sign-out is off since then.
        shortcuts.enableShortcuts(shown.map { it.chat })
        shortcuts.dynamicShortcuts = shown.mapIndexed(::shortcut)
        if (shown.isEmpty()) blankPinned()
    }

    /** No app can take away what the person pinned, and Android goes on to show its name. So it gets that of the app. */
    private fun blankPinned() {
        val pinned = shortcuts.getShortcuts(ShortcutManager.FLAG_MATCH_PINNED).filter { it.isEnabled }.map { it.id }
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
        return ShortcutInfo
            .Builder(context, target.chat)
            .setShortLabel(target.name.ifBlank { context.applicationInfo.loadLabel(context.packageManager) })
            .setIcon(Icon.createWithResource(context, icon))
            .setCategories(setOf(CATEGORY))
            .setIntent(open ?: Intent(Intent.ACTION_MAIN))
            .setLongLived(true)
            .setRank(rank)
            .build()
    }

    private companion object {
        /** As many as Android shows. */
        const val MOST = 8

        /** Also in `composer_share_targets`. */
        const val CATEGORY = "build.zeros.composer.CHAT"
    }
}
