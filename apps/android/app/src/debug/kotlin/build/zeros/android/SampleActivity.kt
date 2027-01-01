package build.zeros.android

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.KeyboardShortcutGroup
import android.view.Menu
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import build.zeros.android.cloud.SampleCloud
import build.zeros.android.cloud.SamplePhone
import build.zeros.android.cloud.SampleScenes
import build.zeros.android.cloud.offerNewSessions
import build.zeros.composer.field.fieldKeys
import build.zeros.composer.intake.handOn
import build.zeros.design.ZerosTheme
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel

/**
 * The app with a sample server instead of the real one, to try it by hand without an account. Only debug builds have it.
 *
 *     adb shell am start -n build.zeros.android.alpha/build.zeros.android.SampleActivity --es scene answer
 *
 * plays one of [SampleScenes] in the open app, or starts the app first. In Android's share window it is "Zeros sample".
 */
class SampleActivity : ComponentActivity() {
    private val sample by lazy { sample(applicationContext) }
    internal val phone get() = sample.phone

    override fun attachBaseContext(newBase: Context) {
        super.attachBaseContext(newBase)
        useDarkParts()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        useWholeScreen()
        super.onCreate(savedInstanceState)
        setContent { ZerosTheme { phone.Screen(onLeave = { moveTaskToBack(true) }) } }
        if (savedInstanceState == null) take(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        take(intent)
    }

    private fun take(intent: Intent) {
        intent.getStringExtra("scene")?.let(sample.scenes::play)
        phone.share.take(intent)
    }

    override fun onProvideKeyboardShortcuts(
        data: MutableList<KeyboardShortcutGroup>,
        menu: Menu?,
        deviceId: Int,
    ) {
        super.onProvideKeyboardShortcuts(data, menu, deviceId)
        if (phone.fields.composers.hasField) data += fieldKeys(resources)
    }

    internal companion object {
        private var sample: Sample? = null

        private fun sample(context: Context): Sample = sample ?: Sample(context).also { sample = it }

        /** The next activity finds everything as at first. */
        fun startOver() {
            sample?.scope?.cancel()
            sample = null
        }
    }
}

/** It outlives the activity, as in the real app. */
private class Sample(
    context: Context,
) {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val cloud =
        SampleCloud { scope }.also {
            if (BuildConfig.NEW_SESSION) it.offerNewSessions(scope)
        }
    val scenes = SampleScenes(cloud, scope)
    val phone = SamplePhone(cloud, scope, Dispatchers.Main, context).also { it.start() }
}

/** What another app shares with "Zeros sample" goes to [SampleActivity], as the app's own window for it does. */
class SampleShareActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        handOn(ComponentName(this, SampleActivity::class.java))
        finish()
    }
}
