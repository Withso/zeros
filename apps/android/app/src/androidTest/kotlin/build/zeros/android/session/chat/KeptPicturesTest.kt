package build.zeros.android.session.chat

import android.graphics.Bitmap
import android.util.Base64
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertWidthIsEqualTo
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.useAppWindow
import build.zeros.core.markdown.Block
import build.zeros.core.turns.Author
import build.zeros.design.ZerosTheme
import build.zeros.session.chat.ChatSources
import kotlinx.coroutines.awaitCancellation
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import kotlin.math.abs
import kotlin.math.roundToInt

/** The pictures of a chat, read the way the app reads them. */
@RunWith(AndroidJUnit4::class)
class KeptPicturesTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val chat = FakeChat()
    private val files = mutableMapOf<String, ByteArray>()
    private val sources =
        object : ChatSources by EmptyWorkspace {
            override suspend fun bytes(address: String) = files[address]
        }

    private fun chat(vararg blocks: Block) {
        chat.state = ChatSamples.messages(ChatSamples.said("pictures", *blocks))
        compose.useAppWindow()
        compose.setContent { ZerosTheme { chat.Screens(sources) } }
    }

    @Test
    fun fourMessagesShareOnePendingPhoto() {
        var loads = 0
        val slow =
            object : ChatSources by EmptyWorkspace {
                override suspend fun portrait(address: String): ByteArray? {
                    loads++
                    awaitCancellation()
                }
            }
        val author = Author("Maya", "https://pictures.example.com/member.png")
        chat.state = ChatSamples.messages(*Array(4) { ChatSamples.asked("Message $it", author = author) })
        compose.useAppWindow()
        compose.setContent { ZerosTheme { chat.Screens(slow) } }
        compose.waitForIdle()
        assertEquals(1, loads)
    }

    @Test
    fun aPictureCanStandInItsAddress() {
        chat(Block.Picture(address(width = 300, height = 60), "Drawn"))
        compose.waitUntil(TIMEOUT) {
            val height = compose.onNodeWithContentDescription("Drawn").getUnclippedBoundsInRoot().height
            abs(height.value - 60f) < 1f
        }
        compose.onNodeWithContentDescription("Drawn").assertWidthIsEqualTo(300.dp)
    }

    @Test
    fun aPictureThatCantBeShownSaysWhatItWas() {
        chat(
            Block.Picture("gone.png", "The chart"),
            Block.Picture("data:image/png;base64,AAAA", "Not a picture"),
            Block.Picture("data:broken", ""),
        )
        for (text in listOf("The chart", "Not a picture", "This picture can’t be shown")) {
            compose.waitUntil(TIMEOUT) { compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty() }
        }
        compose.onNodeWithText("The chart").assert(hasStateDescription("This picture can’t be shown"))
    }

    @Test
    fun aFileThatWasWrittenAgainIsShownAsItIsNow() {
        val picture = Block.Picture("shot.png", "Shot")
        files["shot.png"] = png(width = 100, height = 40)
        chat(picture)
        waitForWidths(100)
        files["shot.png"] = png(width = 200, height = 40)
        val said = listOf(ChatSamples.said("pictures", picture), ChatSamples.said("later", picture, id = "later"))
        chat.state = ChatSamples.messages(*said.toTypedArray())
        waitForWidths(100, 200)
    }

    private fun waitForWidths(vararg widths: Int) =
        compose.waitUntil(TIMEOUT) {
            val shown = compose.onAllNodesWithContentDescription("Shot").fetchSemanticsNodes()
            shown.map { (it.size.width / compose.density.density).roundToInt() } == widths.asList()
        }

    private companion object {
        const val TIMEOUT = 5_000L

        fun png(
            width: Int,
            height: Int,
        ): ByteArray {
            val bytes = ByteArrayOutputStream()
            Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).compress(Bitmap.CompressFormat.PNG, 100, bytes)
            return bytes.toByteArray()
        }

        fun address(
            width: Int,
            height: Int,
        ) = "data:image/png;base64," + Base64.encodeToString(png(width, height), Base64.DEFAULT)
    }
}
