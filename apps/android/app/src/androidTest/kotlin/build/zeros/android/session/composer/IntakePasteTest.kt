package build.zeros.android.session.composer

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.net.Uri
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputContentInfo
import androidx.activity.ComponentActivity
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.performSemanticsAction
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.composer.intake.Received
import build.zeros.composer.intake.Source
import build.zeros.composer.intake.receivesPastes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The clipboard and the keyboard: frames 25, 29 and 30. */
@RunWith(AndroidJUnit4::class)
class IntakePasteTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val field = TextFieldState("See ")
    private val received = mutableListOf<Received>()
    private val picture = Uri.parse("content://notes.app/pictures/7")
    private lateinit var view: View

    @Before
    fun showField() {
        rule.setContent {
            val focus = remember { FocusRequester() }
            view = LocalView.current
            BasicTextField(field, Modifier.focusRequester(focus).receivesPastes({ it.length > 100 }, received::add))
            LaunchedEffect(focus) { focus.requestFocus() }
        }
    }

    private fun paste(clip: ClipData) {
        rule.runOnUiThread {
            rule.activity.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
        }
        rule.onNode(hasSetTextAction()).performSemanticsAction(SemanticsActions.PasteText)
        rule.waitForIdle()
    }

    private fun clip(
        kinds: List<String>,
        vararg items: ClipData.Item,
    ) = ClipData("", kinds.toTypedArray(), items[0]).apply { items.drop(1).forEach(::addItem) }

    @Test
    fun aCopiedPictureIsATile() {
        paste(clip(listOf("image/png"), ClipData.Item(picture)))
        assertEquals(listOf(Source(picture)), received.single().files)
        assertEquals(null, received.single().text)
        assertEquals("See ", field.text.toString())
    }

    @Test
    fun wordsGoIntoTheField() {
        paste(ClipData.newPlainText("", "https://zeros.build"))
        assertEquals("See https://zeros.build", field.text.toString())
        assertTrue(received.isEmpty())
    }

    @Test
    fun longTextIsATile() {
        val long = "All of the log\n".repeat(20)
        paste(ClipData.newPlainText("", long))
        assertEquals(long, received.single().text)
        assertEquals("See ", field.text.toString())
    }

    @Test
    fun aPictureWithItsWordsIsBoth() {
        paste(clip(listOf("image/png", "text/plain"), ClipData.Item(picture), ClipData.Item("the row")))
        assertEquals(listOf(Source(picture)), received.single().files)
        assertEquals("See the row", field.text.toString())
    }

    @Test
    fun aPictureFromTheKeyboardIsATile() {
        val (keyboard, info) = keyboard()
        assertTrue("keyboards see that pictures are welcome", info.contentMimeTypes.orEmpty().isNotEmpty())
        val sticker = InputContentInfo(picture, ClipDescription("Working", arrayOf("image/webp")))
        assertTrue(rule.runOnUiThread<Boolean> { keyboard.commitContent(sticker, 0, null) })
        rule.waitForIdle()
        assertEquals(listOf(Source(picture)), received.single().files)
        assertEquals("See ", field.text.toString())
    }

    private fun keyboard(): Pair<InputConnection, EditorInfo> {
        val info = EditorInfo()
        rule.waitUntil(20_000) { rule.runOnUiThread<Boolean> { view.onCheckIsTextEditor() } }
        val keyboard = rule.runOnUiThread<InputConnection?> { view.onCreateInputConnection(info) }
        assertNotNull(keyboard)
        return keyboard!! to info
    }
}
