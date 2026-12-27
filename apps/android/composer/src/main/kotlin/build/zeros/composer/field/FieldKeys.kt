package build.zeros.composer.field

import android.content.res.Resources
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.KeyboardShortcutInfo
import build.zeros.composer.R

/** What a real keyboard does in the message field, for the list that Android shows for the Search key and /. */
public fun fieldKeys(resources: Resources): KeyboardShortcutGroup {
    val key = { label: Int, code: Int, modifiers: Int ->
        KeyboardShortcutInfo(resources.getString(label), code, modifiers)
    }
    return KeyboardShortcutGroup(
        resources.getString(R.string.composer_keys),
        listOf(
            key(R.string.composer_send, KeyEvent.KEYCODE_ENTER, 0),
            key(R.string.composer_keys_line, KeyEvent.KEYCODE_ENTER, KeyEvent.META_SHIFT_ON),
            key(R.string.composer_keys_pick, KeyEvent.KEYCODE_TAB, 0),
            key(R.string.composer_keys_close, KeyEvent.KEYCODE_ESCAPE, 0),
        ),
    )
}
