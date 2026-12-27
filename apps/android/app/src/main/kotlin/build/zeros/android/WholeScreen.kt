package build.zeros.android

import android.content.res.Configuration
import android.graphics.Color
import android.view.ContextThemeWrapper
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge

/** Draws behind the system's bars, whose icons stay light, because the app is always dark. */
internal fun ComponentActivity.useWholeScreen() {
    enableEdgeToEdge(
        statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
    )
}

/**
 * Makes Android's own parts dark too, such as the bar over selected words, on a phone in light mode. Goes into
 * `attachBaseContext`, because Android takes it only before anything reads the resources.
 */
internal fun ContextThemeWrapper.useDarkParts() {
    applyOverrideConfiguration(Configuration().apply { uiMode = Configuration.UI_MODE_NIGHT_YES })
}
