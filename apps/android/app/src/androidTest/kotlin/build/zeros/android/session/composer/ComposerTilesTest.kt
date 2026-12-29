package build.zeros.android.session.composer

import android.graphics.Bitmap
import android.media.ExifInterface
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.core.graphics.createBitmap
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.composer.ComposerSamples.Companion.MATCH
import build.zeros.android.session.composer.ComposerSamples.Companion.file
import build.zeros.composer.ComposerNotice
import build.zeros.composer.ComposerProblem
import build.zeros.composer.SendLook
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.WaitsFor
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Composer 22, 23, 30 and 33 to 51: what is attached, and what can be wrong with it. */
@RunWith(AndroidJUnit4::class)
class ComposerTilesTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val screen by lazy { ComposerScreen(rule) }
    private val shot get() = screen.samples.shot()
    private val photos get() = List(PHOTOS) { screen.samples.photoTile(it) }

    @Before
    fun show() = screen.show()

    private fun attach(
        vararg tiles: Tile,
        words: String = MATCH,
        send: SendLook = SendLook.On,
        waitsFor: WaitsFor = WaitsFor.Turn,
    ) {
        screen.write(words, screen.look.copy(tiles = tiles.asList(), send = send, waitsFor = waitsFor))
        // The pictures of the tiles are read beside the drawing.
        Thread.sleep(PICTURES)
        rule.waitForIdle()
    }

    private fun button(label: String) = rule.onNodeWithContentDescription(label)

    private fun tile(name: String) = rule.onNodeWithContentDescription("$name, ", substring = true)

    private fun done() = screen.actions.done

    @Test
    fun aQuoteLeadsBackToItsPlace() {
        attach(ComposerSamples.quote, words = "why not the timing of the phone?")
        rule.onNodeWithText("Quote from this chat", useUnmergedTree = true).assertIsDisplayed()
        screen.save(22)
        rule.onNodeWithText("“with the same timing”", useUnmergedTree = true).performClick()
        assertEquals(listOf("open ${ComposerSamples.quote.content}"), done())
    }

    @Test
    fun aMovedQuoteNamesAnotherChatAndOpensTheOriginalMessage() {
        val quote = ComposerSamples.quote
        val source = (quote.content as TileContent.Quote).copy(chatId = "source")
        attach(quote.copy(content = source))
        rule.onNodeWithText("Quote from another chat", useUnmergedTree = true).assertIsDisplayed()
        rule.onNodeWithText("“with the same timing”", useUnmergedTree = true).performClick()
        assertEquals(listOf("open $source"), done())
    }

    @Test
    fun aCommentHasItsAuthorAndItsLine() {
        attach(ComposerSamples.comment, words = "can you fix this one?")
        rule.onNodeWithText("Maya: use the shared timing", useUnmergedTree = true).assertIsDisplayed()
        rule.onNodeWithText("ActivityLead.swift, line 42", useUnmergedTree = true).assertIsDisplayed()
        screen.save(23)
    }

    @Test
    fun aLongPasteIsATile() {
        attach(
            Tile("text", TileContent.PastedText("Working rows. ".repeat(350)), ComposerSamples.READY),
            words = "turn this into tasks",
        )
        rule.onNodeWithText("4,900 characters", useUnmergedTree = true).assertIsDisplayed()
        screen.save(30)
        rule.onNodeWithText("Pasted text", useUnmergedTree = true).performClick()
        rule.waitForIdle()
        screen.save("composer-030-open")
        button("Close").performClick()
        assertEquals(emptyList<String>(), done())
    }

    @Test
    fun aPicture() {
        attach(shot, words = "")
        button("Send").assertIsEnabled()
        screen.save(33)
        attach(shot)
        screen.save(34)
        val field = rule.onNode(hasSetTextAction()).getUnclippedBoundsInRoot()
        val tile = tile("Screenshot").getUnclippedBoundsInRoot()
        tile("Screenshot").assertHeightIsEqualTo(64.dp)
        assert(tile.bottom <= field.top) { "$tile above $field" }
        button("Remove Screenshot").performClick()
        assertEquals(listOf("remove shot"), done())
    }

    @Test
    fun picturesAndFilesStandInOneRow() {
        attach(shot, photos[1], ComposerSamples.spec)
        rule.onNodeWithText("4 KB", useUnmergedTree = true).assertIsDisplayed()
        screen.save(35)
        screen.rest()
        attach(shot, *photos.toTypedArray())
        screen.save(36)
    }

    @Test
    fun everyKindHasItsSign() {
        attach(ComposerSamples.spec, ComposerSamples.chat, words = "read all of it, then write the note")
        screen.save(37)
        attach(
            file("brand-guide.pdf", 6_100_000),
            file("measurements.csv", 212_000),
            file("PuzzleGlyph.swift", 3_000),
        )
        screen.save("composer-037-kinds-1")
        attach(file("interview.m4a", 14_000_000), file("notes.docx", 48_000), file("run.sh", 900))
        rule.onNodeWithText("900 B", useUnmergedTree = true).assertExists()
        screen.save("composer-037-kinds-2")
    }

    @Test
    fun aFilmHasItsLengthAndAMenu() {
        attach(screen.samples.film(), shot, words = "the rows jump at the start")
        rule.onNodeWithText("0:42", useUnmergedTree = true).assertIsDisplayed()
        tile("film-of-home.mp4").performTouchInput { longClick(durationMillis = HOLD) }
        rule.waitForIdle()
        screen.save(38)
        rule.onNodeWithText("Use as pictures").performClick()
        rule.waitForIdle()
        assertEquals(listOf("pictures of film"), done())
    }

    @Test
    fun uploadsTellHowFarTheyAre() {
        attach(
            shot,
            screen.samples.photoTile(1, TileState.Uploading(1_536_000)),
            file("brand-guide.pdf", 6_100_000, TileState.Uploading(2_562_000)),
            screen.samples.photoTile(3, TileState.Waiting),
            send = SendLook.On,
        )
        rule.onNodeWithText("64%", useUnmergedTree = true).assertIsDisplayed()
        rule.onNodeWithText("42%", useUnmergedTree = true).assertIsDisplayed()
        button("Photo 3, waits for its upload").assertExists()
        screen.save(39)
    }

    @Test
    fun aPictureOpensOverTheWholeScreen() {
        attach(shot, photos[1], photos[2])
        tile("Photo 1").performClick()
        Thread.sleep(PICTURES)
        rule.waitForIdle()
        screen.save(41)
        rule.onNodeWithText("2 of 3").assertIsDisplayed()
        button("Remove").performClick()
        rule.waitForIdle()
        assertEquals(listOf("remove photo-1"), done())
        button("Close").performClick()
        rule.waitForIdle()
        rule.onAllNodesWithText("2 of 3").assertCountEquals(0)
    }

    @Test
    fun aPhotoStandsAsItWasTaken() {
        // The camera was held upright, which it only notes beside the picture.
        val photo = rule.activity.cacheDir.resolve("upright.jpg")
        photo.outputStream().use { createBitmap(400, 300).compress(Bitmap.CompressFormat.JPEG, 90, it) }
        ExifInterface(photo.path).apply {
            setAttribute(ExifInterface.TAG_ORIENTATION, "${ExifInterface.ORIENTATION_ROTATE_90}")
            saveAttributes()
        }
        val content = TileContent.File("upright.jpg", "image/jpeg", photo.length(), photo.path, preview = photo.path)
        attach(Tile("upright", content, ComposerSamples.READY))
        tile("upright.jpg").performClick()
        val picture = hasContentDescription("upright.jpg") and hasContentDescription(",", substring = true).not()
        rule.waitUntil(20_000) { rule.onAllNodes(picture).fetchSemanticsNodes().isNotEmpty() }
        val place = rule.onNode(picture).getUnclippedBoundsInRoot()
        assertTrue("$place", place.bottom - place.top > place.right - place.left)
    }

    @Test
    fun aTileThatWasTakenAwayComesBack() {
        attach(photos[1], ComposerSamples.spec)
        screen.look = screen.look.copy(notice = ComposerNotice.Removed)
        rule.onNodeWithText("Undo", useUnmergedTree = true).assertIsDisplayed()
        screen.save(42)
        rule.onNodeWithText("Undo", useUnmergedTree = true).performClick()
        assertEquals(listOf("undo"), done())
    }

    @Test
    fun faultyOnesSayWhy() {
        val film = file("holiday-film.mov", 900_000_000, TileState.TooLarge)
        attach(shot, film)
        screen.save(44)
        rule.onNodeWithText("Too large", useUnmergedTree = true).performClick()
        attach(shot, file("assets.zip", 18_000_000, TileState.NotAllowed))
        rule.onNodeWithText("Not allowed", useUnmergedTree = true).assertIsDisplayed()
        screen.save(45)
        attach(shot, file("film-of-home.mp4", 38_000_000, TileState.Failed), send = SendLook.Off)
        button("Send").assertIsNotEnabled()
        screen.save(46)
        rule.onNodeWithText("Couldn’t upload", useUnmergedTree = true).performClick()
        attach(file("sketch.png", 1, TileState.NotFound, "image/png"), photos[1])
        rule.onNodeWithText("Not found", useUnmergedTree = true).assertIsDisplayed()
        screen.save(47)
        assertEquals(listOf("explain holiday-film.mov", "retry film-of-home.mp4"), done())
    }

    @Test
    fun theFirstThatWaitsSaysForWhat() {
        attach(
            screen.samples.shot(TileState.Waiting),
            screen.samples.photoTile(1, TileState.Waiting),
            waitsFor = WaitsFor.Connection,
        )
        rule.onNodeWithText("Waits for connection", useUnmergedTree = true).assertIsDisplayed()
        screen.save(48)
        screen.title = ComposerScreen.asleep
        attach(
            screen.samples.shot(TileState.Waiting),
            screen.samples.photoTile(1, TileState.Waiting),
            waitsFor = WaitsFor.Workspace,
        )
        rule.onNodeWithText("Waits for the workspace", useUnmergedTree = true).assertIsDisplayed()
        screen.save(49)
    }

    @Test
    fun moreThanOneMessageCanCarry() {
        attach(shot, *photos.toTypedArray())
        screen.look = screen.look.copy(problem = ComposerProblem.LeftOut(12))
        rule.onNodeWithText("12 files were left out").assertIsDisplayed()
        rule.onNodeWithText("100 fit in one message").assertIsDisplayed()
        screen.save(50)
        button("Close").performClick()
        assertEquals(listOf("close the problem"), done())
    }

    @Test
    fun theFaultyOneStaysAlone() {
        attach(file("assets.zip", 18_000_000, TileState.NotAllowed), words = "", send = SendLook.Off)
        button("Send").assertIsNotEnabled()
        screen.save(51)
    }

    private companion object {
        const val PHOTOS = 5
        const val PICTURES = 150L
        const val HOLD = 1_000L
    }
}
