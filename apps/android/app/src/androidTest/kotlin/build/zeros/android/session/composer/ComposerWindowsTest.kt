package build.zeros.android.session.composer

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.os.SystemClock
import android.provider.MediaStore
import android.view.ActionMode
import android.view.InputDevice
import android.view.KeyEvent
import android.view.Menu
import android.view.Window
import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.AccessibilityAction
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsPropertyKey
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEqualTo
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.assertWidthIsEqualTo
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.core.net.toUri
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.endSwipe
import build.zeros.android.session.composer.ComposerSamples.Companion.MATCH
import build.zeros.android.session.composer.ComposerSamples.Companion.PARITY
import build.zeros.android.session.composer.ComposerSamples.Companion.words
import build.zeros.android.swipeBack
import build.zeros.composer.SendLook
import build.zeros.composer.StopLook
import build.zeros.core.composer.Words
import build.zeros.core.composer.part
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Composer 12 to 20, 27, 43, 64 and 88: the field between Android's own menus, windows and keyboards. */
@RunWith(AndroidJUnit4::class)
class ComposerWindowsTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val screen by lazy { ComposerScreen(rule) }
    private val on get() = screen.look.copy(send = SendLook.On)
    private val clipboard get() = rule.activity.getSystemService(ClipboardManager::class.java)

    /** Android's menu over the words. */
    private var menu: ActionMode? = null

    private inner class SeesMenus(
        private val window: Window.Callback,
    ) : Window.Callback by window {
        override fun onActionModeStarted(mode: ActionMode) {
            menu = mode
            window.onActionModeStarted(mode)
        }

        override fun onActionModeFinished(mode: ActionMode) {
            menu = null
            window.onActionModeFinished(mode)
        }
    }

    @Before
    fun show() {
        screen.show()
        rule.runOnUiThread { rule.activity.window.run { callback = SeesMenus(callback) } }
    }

    private fun field() = rule.onNode(hasSetTextAction())

    private fun button(label: String) = rule.onNodeWithContentDescription(label)

    private fun tap(text: String) {
        rule.onAllNodesWithText(text, useUnmergedTree = true)[0].performClick()
        rule.waitForIdle()
    }

    private fun openPlus() {
        button("Add photos or files").performClick()
        rule.waitForIdle()
    }

    private fun act(action: SemanticsPropertyKey<AccessibilityAction<() -> Boolean>>) {
        field().performSemanticsAction(action)
        rule.waitForIdle()
    }

    private fun pictures(count: Int): ClipData {
        val items = List(count) { ClipData.Item("content://photos/$it".toUri()) }
        return ClipData(ClipDescription("", arrayOf("image/png")), items[0]).apply { items.drop(1).forEach(::addItem) }
    }

    private val said get() = screen.state.words.words
    private val done get() = screen.actions.done

    /** A long press on the letter at [index]. */
    private fun hold(index: Int) {
        val layouts = mutableListOf<TextLayoutResult>()
        val layout = field().fetchSemanticsNode().config[SemanticsActions.GetTextLayoutResult]
        assertEquals(true, layout.action?.invoke(layouts))
        val place = layouts.single().getBoundingBox(index).center
        field().performTouchInput { longClick(place) }
        rule.waitForIdle()
    }

    /** From [start] to [end], as after pulling the handles there. */
    private fun select(
        start: Int,
        end: Int,
    ) {
        hold(start + 2)
        rule.runOnUiThread {
            screen.state.words.show(
                screen.state.words.edited
                    .copy(start = start, end = end),
            )
        }
        rule.waitForIdle()
    }

    /** Android brings it a moment later. */
    private fun shownMenu(): Menu {
        rule.waitUntil(20_000) { menu != null }
        return checkNotNull(menu).menu
    }

    private fun pick(id: Int) {
        val menu = shownMenu()
        rule.runOnUiThread { assertTrue(menu.performIdentifierAction(id, 0)) }
        rule.waitForIdle()
    }

    @Test
    fun holdingAWordOpensAndroidsMenu() {
        clipboard.setPrimaryClip(ClipData.newPlainText("", "the loader"))
        screen.write(PARITY, on)
        val start = PARITY.indexOf("parity")
        select(start, start + "parity tests".length)
        val names = listOf(android.R.string.cut, android.R.string.copy, android.R.string.paste)
        val offered = shownMenu().let { menu -> List(menu.size()) { "${menu.getItem(it).title}" } }
        assertEquals(names.map(rule.activity::getString), offered.take(names.size))
        screen.save(12)
        pick(android.R.id.copy)
        assertEquals("parity tests", "${clipboard.primaryClip?.getItemAt(0)?.text}")
        assertEquals(PARITY, said.text)
        select(start, start + "parity tests".length)
        pick(android.R.id.cut)
        assertEquals("Run the  again and fix what fails", said.text)
        act(SemanticsActions.PasteText)
        assertEquals(PARITY, said.text)
    }

    @Test
    fun aCopiedPictureIsOfferedInTheEmptyField() {
        clipboard.setPrimaryClip(pictures(1))
        screen.write()
        field().performTouchInput { longClick() }
        rule.waitForIdle()
        screen.save(29)
        pick(android.R.id.paste)
        assertEquals(listOf("take 1"), done)
        assertEquals("", said.text)
    }

    @Test
    fun aWordIsChosenByHoldingIt() {
        screen.write(PARITY, on)
        hold(PARITY.indexOf("parity") + 2)
        val chosen = screen.state.words.edited
        assertEquals("parity", PARITY.substring(chosen.start, chosen.end))
    }

    @Test
    fun copiedPillsArePillsAgainInAnotherChat() {
        screen.home = "withso/zeros"
        val words = words("use the same curve as in {} for the rows", ComposerSamples.stream)
        val start = words.text.indexOf("same")
        val copied = words.part(start, words.text.length)
        screen.write(words, on)
        select(start, words.text.length)
        screen.save(64)
        pick(android.R.id.copy)
        val path = ComposerSamples.stream.path
        assertEquals("same curve as in $path for the rows", "${clipboard.primaryClip?.getItemAt(0)?.text}")
        screen.write()
        act(SemanticsActions.PasteText)
        assertEquals(copied, said)
        // The same path is another file there.
        screen.home = "another repository"
        screen.write()
        act(SemanticsActions.PasteText)
        assertEquals(Words("same curve as in $path for the rows"), said)
    }

    @Test
    fun largestTextLeavesTheButtonsAsTheyAre() {
        val title = { rule.onNodeWithText("iOS native redesign").getUnclippedBoundsInRoot().height }
        val before = title()
        screen.textSize = 2f
        screen.write(PARITY, on)
        assertTrue(title() > before * 1.4f)
        button("Send").assertWidthIsEqualTo(44.dp).assertHeightIsEqualTo(48.dp)
        button("Dictate").assertWidthIsEqualTo(40.dp).assertHeightIsEqualTo(48.dp)
        button("Add photos or files").assertWidthIsEqualTo(44.dp).assertHeightIsEqualTo(48.dp)
        rule.onNodeWithText("Full access").assertIsNotDisplayed()
        screen.save(14)
        rule.onNodeWithText("Opus 5.6").performClick()
        rule.onNodeWithText("Full access").performScrollTo().performClick()
        screen.save("composer-014-menu")
        rule.onNodeWithText("Reads and plans, changes nothing", useUnmergedTree = true).performScrollTo().performClick()
        rule.waitForIdle()
        assertEquals(listOf("load agents", "plan true"), done)
    }

    private fun openPhotos(): FakePhotoWindow {
        assumeTrue(screen.photoWindow != null)
        screen.write(keyboard = 0.dp)
        openPlus()
        tap("Photos")
        return checkNotNull(screen.photoWindow).also { assertTrue(it.isOpen) }
    }

    @Test
    fun tappingTheFieldLeavesPhotosEvenWithoutAKeyboardInset() {
        val photos = openPhotos()
        field().performTouchInput { click() }
        rule.waitForIdle()
        assertFalse(photos.isOpen)
        assertTrue(screen.state.isFocused)
    }

    @Test
    fun activatingTheFieldWithTalkBackLeavesPhotos() {
        val photos = openPhotos()
        act(SemanticsActions.OnClick)
        assertFalse(photos.isOpen)
        assertTrue(screen.state.isFocused)
    }

    @Test
    fun backClosesPhotosBeforeTheField() {
        val photos = openPhotos()
        rule.swipeBack(.8f)
        rule.endSwipe()
        assertFalse(photos.isOpen)
        assertTrue(screen.state.isFocused)
    }

    @Test
    fun pressingAddAgainClosesPhotos() {
        val photos = openPhotos()
        openPlus()
        assertFalse(photos.isOpen)
        button("Close").assertDoesNotExist()
    }

    @Test
    fun photosStandHalfHighBelowTheField() {
        val photos = screen.photoWindow
        assumeTrue(photos != null)
        screen.write()
        openPlus()
        tap("Photos")
        assertTrue(photos!!.isOpen)
        assertFalse(photos.isWhole)
        assertTrue(photos.looks.isOrderedSelection)
        rule.runOnUiThread { photos.tap("content://photos/1".toUri()) }
        rule.waitForIdle()
        assertEquals(listOf("add 1"), done)
        screen.look = on.copy(tiles = listOf(screen.samples.shot()))
        rule.waitForIdle()
        Thread.sleep(PICTURES)
        screen.save(16)
        val close = button("Close").getUnclippedBoundsInRoot()
        val send = button("Send").getUnclippedBoundsInRoot()
        // The edge of the field, the gap, and the edge and the handle of the photos.
        (close.top - send.bottom).assertIsEqualTo(1.dp + 8.dp + 1.dp + 20.dp, "between Send and Close")
        rule.runOnUiThread { screen.state.words.show(Words(MATCH)) }
        screen.look =
            screen.look.copy(
                tiles = listOf(screen.samples.shot(), screen.samples.photoTile(2), screen.samples.photoTile(4)),
            )
        rule.waitForIdle()
        Thread.sleep(PICTURES)
        screen.save(17)
        button("Search").performClick()
        rule.waitForIdle()
        assertTrue(photos.isWhole)
        button("Close").performClick()
        rule.waitForIdle()
        button("Close").assertDoesNotExist()
        assertFalse(photos.isOpen)
        assertEquals(MATCH, said.text)
    }

    @Test
    fun withoutAPanelThePhotosHaveTheirOwnWindow() {
        assumeTrue(screen.photoWindow == null)
        screen.windows.chosen = listOf("content://photos/2".toUri(), "content://photos/1".toUri())
        openPlus()
        tap("Photos")
        assertEquals(1, screen.windows.opened.size)
        assertEquals(listOf("add 2"), done)
    }

    @Test
    fun thePictureOfTheCameraGoesIntoTheField() {
        openPlus()
        val hasCamera = rule.activity.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
        assertEquals(hasCamera, rule.onAllNodesWithText("Camera").fetchSemanticsNodes().isNotEmpty())
        assumeTrue(hasCamera)
        tap("Camera")
        assertEquals(listOf<String?>(MediaStore.ACTION_IMAGE_CAPTURE), screen.windows.opened)
        assertEquals("no picture was taken", emptyList<String>(), done)
        screen.windows.chosen = emptyList()
        openPlus()
        tap("Camera")
        assertEquals(listOf("add 1"), done)
        rule.onNodeWithText("Another chat").assertDoesNotExist()
    }

    @Test
    fun severalFilesAtOnce() {
        screen.windows.chosen = listOf("content://files/b".toUri(), "content://files/a".toUri())
        openPlus()
        tap("Files")
        assertEquals(listOf<String?>(Intent.ACTION_OPEN_DOCUMENT), screen.windows.opened)
        assertEquals(listOf("add 2"), done)
    }

    @Test
    fun severalPicturesAreDroppedAtOnce() {
        screen.height = 454.dp
        val drag = screen.hold(pictures(3))
        rule.runOnUiThread {
            drag.start()
            drag.enter()
            drag.move(428f, 676f)
        }
        rule.onNodeWithText("Drop to attach").assertIsDisplayed()
        screen.save(27)
        rule.runOnUiThread { drag.drop(428f, 676f) }
        rule.waitForIdle()
        assertEquals(listOf("take 3"), done)
    }

    @Test
    fun aPictureThatWentAloneLeavesAnEmptyField() {
        screen.write("", on.copy(tiles = listOf(screen.samples.shot())))
        button("Send").performClick()
        assertEquals(listOf("send"), done)
        screen.write("", screen.look.copy(tiles = emptyList(), send = SendLook.Off, stop = StopLook.Ready))
        screen.save(43)
    }

    @Test
    fun whoMayOnlyLookHasNoField() {
        screen.rest(on.copy(stop = StopLook.Ready), Words(MATCH))
        screen.canWrite = false
        rule.waitForIdle()
        field().assertDoesNotExist()
        for (name in listOf("Add photos or files", "Stop the agent", "Dictate")) button(name).assertDoesNotExist()
        rule.onNodeWithText("View only").assertIsDisplayed()
        screen.save(88)
        screen.canWrite = true
        assertEquals(MATCH, said.text)
        field().assertExists()
    }

    @Test
    fun returnSendsAndWithShiftItMakesALine() {
        val keyboard = InputDevice.getDeviceIds().firstOrNull { InputDevice.getDevice(it)?.isVirtual == false }
        assumeTrue("a phone without a keyboard", keyboard != null)
        screen.write(PARITY, on)

        fun press(meta: Int) {
            rule.runOnUiThread {
                for (action in listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) {
                    val now = SystemClock.uptimeMillis()
                    val event = KeyEvent(now, now, action, KeyEvent.KEYCODE_ENTER, 0, meta, keyboard!!, 0)
                    rule.activity.window.decorView
                        .dispatchKeyEvent(event)
                }
            }
            rule.waitForIdle()
        }
        press(KeyEvent.META_SHIFT_ON or KeyEvent.META_SHIFT_LEFT_ON)
        assertEquals("$PARITY\n", said.text)
        assertEquals(emptyList<String>(), done)
        press(0)
        assertEquals("$PARITY\n", said.text)
        assertEquals(listOf("send"), done)
    }

    private companion object {
        /** The pictures of the tiles come from their files. */
        const val PICTURES = 150L
    }
}
