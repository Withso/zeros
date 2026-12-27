package build.zeros.android.session.composer

import android.net.Uri
import android.os.Build
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.composer.intake.PhotoPanel
import build.zeros.composer.intake.hasPhotoPanel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The photo window inside the screen, with a stand-in for Android's own, which no test can tap. */
@RunWith(AndroidJUnit4::class)
class IntakePanelTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val one = Uri.parse("content://photos/1")
    private val two = Uri.parse("content://photos/2")
    private var field by mutableStateOf(emptyList<Uri>())
    private var isWhole by mutableStateOf(false)
    private var isShown by mutableStateOf(true)
    private var isDone = false
    private var hasFailed = false

    private fun show(): FakePhotoWindow {
        val window = FakePhotoWindow(compose.activity)
        val onScreen = OnScreen(compose.activity)
        compose.setContent {
            CompositionLocalProvider(LocalContext provides onScreen) {
                if (!isShown) return@CompositionLocalProvider
                PhotoPanel(
                    chosen = field,
                    onChoose = { field += it },
                    onTakeOut = { field -= it.toSet() },
                    onDone = { isDone = true },
                    onFail = { hasFailed = true },
                    modifier = Modifier.fillMaxWidth().height(400.dp),
                    isWhole = isWhole,
                    provider = window,
                )
            }
        }
        compose.waitForIdle()
        // Robolectric's windows have no token, and without one Android's window never comes.
        assumeTrue(window.isOpen || Build.FINGERPRINT != "robolectric")
        return window
    }

    private fun FakePhotoWindow.does(what: FakePhotoWindow.() -> Unit) {
        compose.runOnUiThread { what() }
        compose.waitForIdle()
    }

    @Test
    fun aTapGivesThePhotoAtOnceAndASecondOneTakesItOut() {
        assumeTrue(Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
        val window = show()
        assertTrue(window.looks.isOrderedSelection)
        assertEquals(100, window.looks.maxSelectionLimit)
        window.does { tap(one) }
        window.does { tap(two) }
        assertEquals(listOf(one, two), field)
        window.does { tap(one) }
        assertEquals(listOf(two), field)
        assertEquals("the window knows it already", emptyList<Uri>(), window.takenBack)
        window.does { done() }
        assertTrue(isDone)
    }

    @Test
    fun aPhotoTakenOutOfTheFieldLosesItsNumber() {
        assumeTrue(Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
        val window = show()
        window.does {
            tap(one)
            tap(two)
        }
        compose.runOnUiThread { field -= one }
        compose.waitForIdle()
        assertEquals(listOf(one), window.takenBack)
        window.does { tap(one) }
        assertEquals(listOf(two, one), field)
        assertEquals("it may come back", listOf(one), window.takenBack)
    }

    @Test
    fun itGrowsAndSaysWhenItFails() {
        assumeTrue(Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
        val window = show()
        assertFalse(window.isWhole)
        isWhole = true
        compose.waitForIdle()
        assertTrue(window.isWhole)
        window.does { fail() }
        assertTrue(hasFailed)
    }

    /** Android says so a moment later, and then nothing can open any more. */
    @Test
    fun itDoesntFailWhenItGoesWithTheScreen() {
        assumeTrue(Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
        val window = show()
        isShown = false
        compose.waitForIdle()
        window.does { fail() }
        assertFalse(hasFailed)
    }

    @Test
    fun olderPhonesDontHaveIt() {
        assumeTrue(Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
        assertFalse(hasPhotoPanel)
    }
}
