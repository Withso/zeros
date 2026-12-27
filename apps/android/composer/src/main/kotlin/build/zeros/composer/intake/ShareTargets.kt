package build.zeros.composer.intake

import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.os.Build
import androidx.annotation.DrawableRes

/** A chat as it stands in Android's share window. */
public data class ShareTarget(
    val chat: String,
    val name: String,
)

/** Puts the last chats on top of Android's share window. Their names are kept by Android until they are taken away. */
public class ShareTargets(
    context: Context,
    @param:DrawableRes private val icon: Int,
) {
    private val context = context.applicationContext
    private val shortcuts = context.getSystemService(ShortcutManager::class.java)

    /** The newest first. An empty list takes all of them away, for signing out. */
    public fun show(chats: List<ShareTarget>) {
        val shown = chats.take(minOf(MOST, shortcuts.maxShortcutCountPerActivity))
        val gone = shortcuts.getShortcuts(ShortcutManager.FLAG_MATCH_DYNAMIC or ShortcutManager.FLAG_MATCH_CACHED)
        shortcuts.removeLongLivedShortcuts(gone.map { it.id } - shown.map { it.chat }.toSet())
        shortcuts.dynamicShortcuts = shown.mapIndexed(::shortcut)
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
        return ShortcutInfo
            .Builder(context, target.chat)
            .setShortLabel(target.name.ifBlank { context.applicationInfo.loadLabel(context.packageManager) })
            .setIcon(Icon.createWithResource(context, icon))
            .setCategories(setOf(CATEGORY))
            .setIntent(open ?: Intent(Intent.ACTION_MAIN))
            .setLongLived(true)
            .setRank(rank)
            .apply {
                // A long press on the app's icon is a place for other things.
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    setExcludedFromSurfaces(ShortcutInfo.SURFACE_LAUNCHER)
                }
            }.build()
    }

    private companion object {
        /** As many as Android shows. */
        const val MOST = 8

        /** The share targets of the app's screen name it, too. */
        const val CATEGORY = "build.zeros.composer.CHAT"
    }
}
