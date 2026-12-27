package build.zeros.android

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import build.zeros.android.cloud.SampleCloud
import build.zeros.android.cloud.SamplePhone
import build.zeros.android.cloud.SampleScenes
import build.zeros.design.ZerosTheme
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob

/**
 * The app with a sample server instead of the real one, to try it by hand without an account. Only debug builds have it.
 *
 *     adb shell am start -n build.zeros.android.alpha/build.zeros.android.SampleActivity --es scene answer
 *
 * plays one of [SampleScenes] in the open app, or starts the app first.
 */
class SampleActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        useWholeScreen()
        super.onCreate(savedInstanceState)
        setContent { ZerosTheme { phone.Screen() } }
        if (savedInstanceState == null) play(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        play(intent)
    }

    private fun play(intent: Intent) {
        intent.getStringExtra("scene")?.let(scenes::play)
    }

    private companion object {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
        val cloud = SampleCloud()
        val scenes = SampleScenes(cloud, scope)
        val phone by lazy { SamplePhone(cloud, scope, Dispatchers.Main).apply { start() } }
    }
}
