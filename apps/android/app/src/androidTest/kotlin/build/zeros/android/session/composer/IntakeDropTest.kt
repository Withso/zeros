package build.zeros.android.session.composer

import android.content.ClipData
import android.content.ClipDescription
import android.net.Uri
import android.view.View
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.isUnspecified
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.composer.intake.DropArea
import build.zeros.composer.intake.DropState
import build.zeros.composer.intake.Held
import build.zeros.composer.intake.Received
import build.zeros.composer.intake.receivesPastes
import build.zeros.composer.intake.words
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Frames 26 to 28: something from another app is held over the chat and let go. */
@RunWith(AndroidJUnit4::class)
class IntakeDropTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val drop = DropState()
    private val field = TextFieldState()
    private val received = mutableListOf<Received>()
    private lateinit var view: View
    private lateinit var beside: View

    @Before
    fun show() {
        compose.setContent {
            view = LocalView.current
            DropArea(drop, TestRules, received::add, Modifier.fillMaxSize()) {
                Box(Modifier.align(Alignment.BottomCenter).fillMaxWidth().height(140.dp)) {
                    BasicTextField(
                        field,
                        Modifier.fillMaxSize().receivesPastes(isLong = { false }, onReceive = received::add),
                    )
                }
            }
        }
        compose.runOnUiThread {
            beside = View(compose.activity)
            compose.activity.addContentView(beside, ViewGroup.LayoutParams(1, 1))
        }
    }

    private val glass get() = drop.held.words?.let { compose.activity.getString(it) }
    private val chat get() = Offset(view.width / 2f, 100f)
    private val words get() = Offset(view.width / 2f, view.height - 20f)

    private fun files(
        vararg names: String,
        kinds: List<String>,
    ): ClipData {
        val items = names.map { ClipData.Item(Uri.parse("content://files/$it")) }
        return ClipData(ClipDescription("", kinds.toTypedArray()), items.first())
            .apply { items.drop(1).forEach(::addItem) }
    }

    private fun hold(clip: ClipData) = ForeignDrag(view, beside, clip)

    private fun <T> ForeignDrag.does(what: ForeignDrag.() -> T): T {
        val result = compose.runOnUiThread { what() }
        compose.waitForIdle()
        return result
    }

    private fun ForeignDrag.moveTo(place: Offset) = does { move(place.x, place.y) }

    private fun ForeignDrag.dropAt(place: Offset) = does { drop(place.x, place.y) }

    @Test
    fun theGlassStaysWhileAPictureIsOverTheChatAndTheField() {
        val drag = hold(files("photo.png", kinds = listOf("image/png")))
        assertTrue(drag.does { start() })
        assertEquals("it is still over the other app", Held.Nothing, drop.held)
        drag.does { enter() }
        drag.moveTo(chat)
        assertEquals(Held.Welcome, drop.held)
        assertEquals(chat, drop.finger)
        drag.moveTo(words)
        assertEquals("over the field too", Held.Welcome, drop.held)
        assertEquals("Drop to attach", glass)
        assertEquals(words, drop.finger)
        drag.does { leave() }
        assertEquals(Held.Nothing, drop.held)
        assertTrue(drop.finger.isUnspecified)
        drag.does { end() }
        assertEquals(emptyList<Received>(), received)
    }

    @Test
    fun severalGoInWithTheirOrderWhereverTheyAreLetGo() {
        listOf(chat, words).forEach { place ->
            received.clear()
            val drag =
                hold(files("1.png", "2.mp4", "3.pdf", kinds = listOf("image/png", "video/mp4", "application/pdf")))
            drag.does { start() }
            drag.does { enter() }
            drag.moveTo(place)
            assertTrue(drag.dropAt(place))
            drag.does { end() }
            assertEquals(Held.Nothing, drop.held)
            val files = received.single().files.map { it.uri.lastPathSegment }
            assertEquals(listOf("1.png", "2.mp4", "3.pdf"), files)
            received.single().close()
        }
        assertEquals("", field.text.toString())
    }

    @Test
    fun aZipIsRefusedBeforeItIsLetGo() {
        val drag = hold(files("assets.zip", kinds = listOf("application/zip")))
        drag.does { start() }
        drag.does { enter() }
        drag.moveTo(chat)
        assertEquals(Held.Refused(Held.Refused.Why.Zip), drop.held)
        assertEquals("Zip files can’t be attached", glass)
        assertFalse(drag.dropAt(chat))
        drag.does { end() }
        assertEquals(Held.Nothing, drop.held)
        assertEquals(emptyList<Received>(), received)
    }

    @Test
    fun wordsAndLinksGoInToo() {
        val drag = hold(ClipData.newPlainText("", "how does it work?"))
        drag.does { start() }
        drag.does { enter() }
        drag.moveTo(chat)
        assertEquals(Held.Welcome, drop.held)
        assertTrue(drag.dropAt(chat))
        assertEquals("how does it work?", received.single().text)
        assertEquals(0, received.single().files.size)

        received.clear()
        val link = hold(ClipData.newRawUri("", Uri.parse("https://preview.zeros.example/rows")))
        link.does { end() }
        link.does { start() }
        link.does { enter() }
        link.moveTo(chat)
        assertTrue(link.dropAt(chat))
        assertEquals("https://preview.zeros.example/rows", received.single().text)
    }

    @Test
    fun aBarePathIsNeverTaken() {
        val drag = hold(ClipData.newRawUri("", Uri.parse("file:///data/user/0/app/files/secret")))
        drag.does { start() }
        drag.does { enter() }
        drag.moveTo(chat)
        drag.dropAt(chat)
        assertEquals(0, received.single().files.size)
        assertNull(received.single().text)
    }
}
