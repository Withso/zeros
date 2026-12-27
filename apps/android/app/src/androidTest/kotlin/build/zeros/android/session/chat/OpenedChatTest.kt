package build.zeros.android.session.chat

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.provider.MediaStore
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeLeft
import androidx.core.content.IntentCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.chat.ChatSamples.asked
import build.zeros.android.session.chat.ChatSamples.messages
import build.zeros.android.session.chat.ChatSamples.said
import build.zeros.android.session.chat.ChatSamples.turns
import build.zeros.android.useAppWindow
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Span
import build.zeros.core.markdown.Target
import build.zeros.design.ZerosTheme
import build.zeros.session.chat.ChatContentState
import build.zeros.session.chat.ChatMessages
import build.zeros.session.chat.ChatScreens
import build.zeros.session.chat.ChatSources
import build.zeros.session.chat.FileState
import build.zeros.session.chat.OpenedChat
import build.zeros.session.chat.rememberOpenedChat
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream

/** What stays when a chat gets another connection, and what it gives to other apps. */
@RunWith(AndroidJUnit4::class)
class OpenedChatTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    /** A workspace with these files, and what was asked of it. */
    private class Workspace(
        val files: Map<String, ByteArray> = emptyMap(),
        val isSlow: Boolean = false,
    ) : ChatSources by EmptyWorkspace {
        val asked = mutableListOf<String>()
        val answer = CompletableDeferred<Unit>()

        override suspend fun loadOlder(): Boolean = true.also { asked += "older" }

        override suspend fun bytes(address: String): ByteArray? {
            asked += address
            if (isSlow && asked.count { it == address } > 1) answer.await()
            return files[address]
        }

        override fun file(path: String): Flow<FileState> {
            asked += path
            return flowOf(if (path.endsWith(".pdf")) FileState.Foreign else FileState.Words("The words of $path", 9))
        }
    }

    /** The app on the screen or behind another one. */
    private class Shown : LifecycleOwner {
        override val lifecycle = LifecycleRegistry.createUnsafe(this).apply { currentState = Lifecycle.State.RESUMED }
    }

    private lateinit var opened: OpenedChat
    private var sources: ChatSources by mutableStateOf(EmptyWorkspace)
    private var requests by mutableStateOf(FakeChat())
    private var state: ChatContentState by mutableStateOf(ChatContentState.Loading)
    private val app = Shown()

    /** What went to other apps. */
    private val started = mutableListOf<Intent>()
    private var isRefused = false

    private inner class OtherApps(
        context: Context,
    ) : ContextWrapper(context) {
        override fun startActivity(intent: Intent) {
            if (isRefused) throw ActivityNotFoundException()
            started += intent
        }
    }

    /** What the share sheet gives to the app that the person chooses. */
    private fun sent(): Intent? =
        IntentCompat.getParcelableExtra(started.single(), Intent.EXTRA_INTENT, Intent::class.java)

    private fun show(state: ChatContentState) {
        this.state = state
        compose.useAppWindow()
        val clock = { ChatSamples.NOW }
        val apps = OtherApps(compose.activity)
        compose.setContent {
            CompositionLocalProvider(LocalContext provides apps, LocalLifecycleOwner provides app) {
                ZerosTheme {
                    opened = rememberOpenedChat("chat", sources, requests, clock)
                    opened.state = this.state
                    ChatScreens(opened, "A chat", asleep = {}) { ChatMessages(opened, PaddingValues()) }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun isShown(text: String) = compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()

    /** Before the picture is there, a tap on its place opens nothing. */
    private fun isPictured(name: String) =
        compose.onAllNodes(hasContentDescription(name) and isEnabled()).fetchSemanticsNodes().isNotEmpty()

    /** An answer with a link to this file. */
    private fun link(path: String) =
        said("See", Block.Paragraph(listOf(Span("the file", target = Target.File(path)))), id = "link")

    private fun open(path: String) {
        show(messages(asked("where?"), link(path)))
        compose.onNodeWithText("the file").performClick()
        compose.waitForIdle()
    }

    @Test
    fun aPersonReadsOnWhenTheConnectionIsAnotherOne() {
        show(messages(*turns(40).toTypedArray()))
        compose.onNode(hasScrollToIndexAction()).performScrollToIndex(31)
        val place = compose.onNodeWithText("question 10").getUnclippedBoundsInRoot().top
        val before = opened
        val next = Workspace()
        sources = next
        requests = FakeChat()
        compose.waitForIdle()
        assertSame(before, opened)
        assertEquals(place, compose.onNodeWithText("question 10").getUnclippedBoundsInRoot().top)
        compose.runOnIdle {
            opened.loadOlder()
            opened.goHome()
        }
        compose.waitForIdle()
        assertEquals(listOf("older"), next.asked)
        assertEquals(listOf("home"), requests.calls)
    }

    @Test
    fun aFileThatIsOpenIsReadAgainOverAnotherConnectionAndStays() {
        sources = Workspace()
        open("docs/rules.md")
        compose.onNodeWithText("The words of docs/rules.md", substring = true).assertIsDisplayed()
        sources = object : ChatSources by EmptyWorkspace {}
        compose.waitForIdle()
        compose.onNodeWithText("The words of docs/rules.md", substring = true).assertIsDisplayed()
    }

    @Test
    fun aPictureThatWasntThereIsLookedForOverAnotherConnection() {
        val first = Workspace(mapOf("one.png" to PNG))
        val next = Workspace(mapOf("one.png" to PNG, "two.png" to PNG))
        sources = first
        show(messages(said("Look", Block.Picture("one.png", "One"), Block.Picture("two.png", "Two"))))
        compose.waitUntil(TIMEOUT) { isPictured("One") && isShown("Two") }
        sources = next
        compose.waitUntil(TIMEOUT) { isPictured("Two") && !isShown("Two") }
        compose.onNodeWithContentDescription("One").assertIsDisplayed()
        assertEquals("the other one is here already", listOf("two.png"), next.asked)
    }

    @Test
    fun twoQuickTapsShareOnce() {
        show(messages(asked("question")))
        compose.runOnIdle { repeat(3) { opened.share("The answer") } }
        compose.waitForIdle()
        assertEquals(1, started.size)
        assertEquals("The answer", sent()?.getStringExtra(Intent.EXTRA_TEXT))
        compose.mainClock.advanceTimeBy(1_000)
        compose.runOnIdle { opened.share("The next one") }
        compose.waitForIdle()
        assertEquals(2, started.size)
    }

    /** The picture is still on its way when the test goes on. */
    private fun shareSlowly(vararg photos: String): Workspace {
        val workspace = Workspace(photos.associateWith { PNG }, isSlow = true)
        sources = workspace
        show(messages(said("Look", *photos.map { Block.Picture(it, it) }.toTypedArray())))
        compose.waitUntil(TIMEOUT) { photos.all(::isPictured) }
        compose.onNodeWithContentDescription(photos.first()).performClick()
        compose.onNodeWithContentDescription("More").performClick()
        compose.onNodeWithText("Share").performClick()
        compose.waitForIdle()
        return workspace
    }

    @Test
    fun aTapOnSomethingElseSharesThatInstead() {
        val workspace = shareSlowly("one.png")
        compose.runOnIdle { opened.share("The answer") }
        compose.waitForIdle()
        assertEquals("The answer", sent()?.getStringExtra(Intent.EXTRA_TEXT))
        workspace.answer.complete(Unit)
        compose.mainClock.advanceTimeBy(1_000)
        compose.waitForIdle()
        assertEquals(1, started.size)
    }

    @Test
    fun aPhotoIsntSharedOverTheNextOne() {
        val workspace = shareSlowly("one.png", "two.png")
        compose.onNodeWithText("1 of 2").assertIsDisplayed()
        compose.onRoot().performTouchInput { swipeLeft() }
        compose.waitForIdle()
        compose.onNodeWithText("2 of 2").assertIsDisplayed()
        workspace.answer.complete(Unit)
        compose.waitForIdle()
        assertEquals(0, started.size)
    }

    @Test
    fun whatCantBeSharedSaysSo() {
        isRefused = true
        show(messages(asked("question")))
        compose.mainClock.autoAdvance = false
        compose.runOnUiThread { opened.share("The answer") }
        compose.mainClock.advanceTimeBy(100)
        compose.onNodeWithText("Couldn’t share it").assertIsDisplayed()
        compose.mainClock.advanceTimeBy(5_000)
        compose.onNodeWithText("Couldn’t share it").assertDoesNotExist()
    }

    @Test
    fun aPhotoIsOnlySharedWhileItIsOnTheScreen() {
        val workspace = Workspace(mapOf("one.png" to PNG), isSlow = true)
        sources = workspace
        show(messages(said("Look", Block.Picture("one.png", "One"))))
        compose.waitUntil(TIMEOUT) { isPictured("One") }
        // Larger ones come from the same file, so the page of the photo waits for it too.
        compose.onNodeWithContentDescription("One").performClick()
        compose.onNodeWithContentDescription("More").performClick()
        compose.onNodeWithText("Share").performClick()
        compose.waitForIdle()
        compose.onNodeWithContentDescription("Close").performClick()
        compose.waitForIdle()
        workspace.answer.complete(Unit)
        compose.waitForIdle()
        assertEquals(0, started.size)
    }

    @Test
    fun aPhotoOfTheWebIsSharedUnderItsOwnName() {
        val address = "https://example.com/shots/Run%20stream.png?size=2"
        sources = Workspace(mapOf(address to PNG))
        show(messages(said("Look", Block.Picture(address, "One"))))
        compose.waitUntil(TIMEOUT) { isPictured("One") }
        compose.onNodeWithContentDescription("One").performClick()
        compose.onNodeWithContentDescription("More").performClick()
        compose.onNodeWithText("Share").performClick()
        compose.waitUntil(TIMEOUT) { started.size == 1 }
        val file = sent()?.let { IntentCompat.getParcelableExtra(it, Intent.EXTRA_STREAM, Uri::class.java) }
        assertEquals("Run stream.png" to "image/png", file?.lastPathSegment to sent()?.type)
    }

    @Test
    fun aPhotoIsSavedToThePicturesOfThePhone() {
        sources = Workspace(mapOf("one.png" to PNG))
        show(messages(said("Look", Block.Picture("one.png", "One"))))
        compose.waitUntil(TIMEOUT) { isPictured("One") }
        compose.onNodeWithContentDescription("One").performClick()
        compose.onNodeWithContentDescription("More").performClick()
        compose.onNodeWithText("Save").performClick()
        compose.waitUntil(TIMEOUT) { isShown("Saved") }
        val ours = "${MediaStore.Images.Media.RELATIVE_PATH} = 'Pictures/Zeros/'"
        try {
            compose.activity.contentResolver.delete(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, ours, null)
        } catch (_: SecurityException) {
            // Robolectric has no pictures to delete.
        }
    }

    @Test
    fun aFileForAnotherAppWaitsUntilZerosIsInFront() {
        sources = Workspace(mapOf("plan.pdf" to byteArrayOf(1)))
        show(messages(asked("where?"), link("plan.pdf")))
        compose.runOnUiThread { app.lifecycle.currentState = Lifecycle.State.STARTED }
        compose.onNodeWithText("the file").performClick()
        compose.waitForIdle()
        assertEquals(0, started.size)
        compose.onNodeWithText("plan.pdf").assertIsDisplayed()
        compose.runOnUiThread { app.lifecycle.currentState = Lifecycle.State.RESUMED }
        compose.waitUntil(TIMEOUT) { started.size == 1 }
        compose.waitUntil(TIMEOUT) { !isShown("plan.pdf") }
    }

    private companion object {
        const val TIMEOUT = 5_000L
        val PNG: ByteArray =
            ByteArrayOutputStream()
                .also {
                    Bitmap
                        .createBitmap(100, 40, Bitmap.Config.ARGB_8888)
                        .compress(Bitmap.CompressFormat.PNG, 100, it)
                }.toByteArray()
    }
}
