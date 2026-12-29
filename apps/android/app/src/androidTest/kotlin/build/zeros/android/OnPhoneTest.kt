package build.zeros.android

import android.graphics.Insets
import android.view.WindowInsets
import android.view.WindowInsets.Type
import android.view.WindowInsetsAnimation
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.size
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class OnPhoneTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    /** A tap aims at where a thing stood a moment before, so it would miss while the phone's own keyboard comes up. */
    @Test
    fun theKeyboardOfThePhoneMovesNothing() {
        compose.useAppWindow()
        compose.setContent {
            OnPhone {
                Box(Modifier.fillMaxSize().imePadding(), Alignment.BottomCenter) {
                    Box(Modifier.size(48.dp).testTag("button"))
                }
            }
        }
        val before = place()
        val window = compose.activity.window.decorView
        val keyboard = Insets.of(0, 0, 0, 300)
        val halfWay = WindowInsets.Builder().setInsets(Type.ime(), keyboard).build()
        val animation = WindowInsetsAnimation(Type.ime(), null, 300)
        compose.runOnUiThread {
            window.dispatchWindowInsetsAnimationPrepare(animation)
            window.dispatchWindowInsetsAnimationStart(animation, WindowInsetsAnimation.Bounds(Insets.NONE, keyboard))
            window.dispatchWindowInsetsAnimationProgress(halfWay, listOf(animation))
        }
        assertEquals(before, place())
    }

    private fun place() = compose.onNodeWithTag("button").fetchSemanticsNode().boundsInWindow
}
