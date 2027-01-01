package build.zeros.android.session.composer

import android.app.Activity
import android.app.job.JobScheduler
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Bitmap
import android.media.ExifInterface
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputContentInfo
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.SoftwareKeyboardController
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.core.graphics.createBitmap
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.pressBack
import build.zeros.android.tellKeyboard
import build.zeros.composer.Composer
import build.zeros.composer.ComposerNotice
import build.zeros.composer.MessageToChange
import build.zeros.composer.SendLook
import build.zeros.composer.SessionNews
import build.zeros.composer.StopLook
import build.zeros.composer.above.ComposerAbove
import build.zeros.composer.above.ComposerPill
import build.zeros.composer.field.ComposerField
import build.zeros.composer.intake.hasPhotoPanel
import build.zeros.composer.intake.shared
import build.zeros.composer.over.CompactLook
import build.zeros.composer.over.ComposerOver
import build.zeros.composer.rememberComposer
import build.zeros.composer.voice.DictationState
import build.zeros.composer.voice.Heard
import build.zeros.core.WireJson
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.CommentSource
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Words
import build.zeros.core.composer.written
import build.zeros.core.link.LinkFrame
import build.zeros.core.link.LinkState
import build.zeros.design.ZerosTheme
import kotlinx.coroutines.Job
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CountDownLatch

/** The field with everything behind it: what is written, attached and sent, and what is still there later. */
@RunWith(AndroidJUnit4::class)
class ComposerFlowTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private lateinit var desk: FakeDesk
    private lateinit var composer: Composer
    private lateinit var view: View
    private lateinit var windows: FakeWindows
    private var photos: FakePhotoWindow? = null
    private var keyboardForTest by mutableStateOf<SoftwareKeyboardController?>(null)
    private var chat by mutableStateOf<ChatAddress?>(null)

    private lateinit var turning: TurningActivity

    @Before
    fun open() {
        rule.runOnUiThread { turning = TurningActivity(rule.activity) }
        desk = FakeDesk(rule.activity)
        chat = desk.chat
        windows = FakeWindows(rule.activity)
        if (hasPhotoPanel) photos = FakePhotoWindow(rule.activity)
        val onScreen = OnScreen(rule.activity)
        rule.setContent {
            view = LocalView.current
            CompositionLocalProvider(
                LocalContext provides onScreen,
                LocalSoftwareKeyboardController provides (keyboardForTest ?: LocalSoftwareKeyboardController.current),
                LocalActivity provides turning,
                LocalActivityResultRegistryOwner provides windows,
            ) {
                ZerosTheme {
                    Box(Modifier.fillMaxSize(), Alignment.BottomCenter) {
                        chat?.let { Field(it) }
                    }
                }
            }
        }
        waitFor { composer.look.value.agent.choice != null }
    }

    @Composable
    private fun Field(chat: ChatAddress) {
        val composer = rememberComposer(desk.composers, chat, desk.link, desk.place, desk.session)
        this.composer = composer
        val look by composer.look.collectAsState()
        Column(Modifier.padding(bottom = composer.state.photosHeight)) {
            look.notice?.let { ComposerPill(it, composer) }
            ComposerAbove(look, composer, composer.dictation)
            ComposerField(look, composer.state, composer, composer.dictation)
        }
        ComposerOver(look, composer.state, composer, photoWindow = photos)
    }

    @After
    fun close(): Unit = rule.runOnUiThread { desk.close() }

    private fun type(text: String) {
        if (!composer.state.isFocused) rule.onNodeWithText("Send follow up").performClick()
        waitFor { composer.state.isFocused }
        rule.onNode(hasSetTextAction()).performTextInput(text)
        rule.waitForIdle()
    }

    private fun tap(name: String) {
        rule.onNodeWithContentDescription(name).performClick()
        rule.waitForIdle()
    }

    private fun onMain(action: () -> Unit) {
        rule.runOnUiThread(action)
        rule.waitForIdle()
    }

    private fun attach(name: String) {
        onMain { composer.add(listOf(desk.other.offer("words".encodeToByteArray(), name, "text/plain"))) }
    }

    private fun picture(name: String): Uri = desk.other.offer("picture".encodeToByteArray(), name, "image/png").uri

    private fun clip(picture: Uri) = ClipData(ClipDescription("", arrayOf("image/png")), ClipData.Item(picture))

    private fun openPhotos(): FakePhotoWindow {
        val photos = checkNotNull(photos)
        tap("Add photos or files")
        rule.onAllNodesWithText("Photos", useUnmergedTree = true)[0].performClick()
        waitFor { photos.isOpen }
        return photos
    }

    private fun sharedPicture() =
        Intent(Intent.ACTION_SEND).setType("image/png").putExtra(Intent.EXTRA_STREAM, picture("rows.png"))

    private fun shared(text: String) =
        checkNotNull(shared(Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, text))).received

    /** Lets time go by for everything that isn't drawn, too. */
    private fun waitFor(
        limit: Long = WAIT,
        what: () -> Boolean,
    ) = try {
        rule.waitUntil(limit) {
            SystemClock.sleep(50)
            // Robolectric's clock runs ahead of the threads that copy and upload.
            Thread.sleep(5)
            rule.waitForIdle()
            what()
        }
    } catch (late: ComposeTimeoutException) {
        val coming = desk.composers.intake.coming.value.size
        throw AssertionError("$coming copies are on their way, and the field has ${composer.look.value}", late)
    }

    private val tiles get() = composer.look.value.tiles
    private val names get() = tiles.map { (it.content as TileContent.File).name }

    @Test
    fun wordsAreSentOnce() {
        type("Run the parity tests again")
        waitFor { composer.look.value.send == SendLook.On }
        tap("Send")
        assertEquals(listOf("Run the parity tests again"), desk.session.words)
        assertEquals(
            "claude",
            desk.session.sent
                .single()
                .second
                ?.agent,
        )
        assertEquals("", composer.state.words.words.text)
        assertEquals(SendLook.Off, composer.look.value.send)
        waitFor { desk.drafts.texts.isEmpty() }
    }

    @Test
    fun aDraftStaysWithItsChat() {
        type("Match this layout")
        chat = desk.address("other")
        rule.waitForIdle()
        assertEquals("", composer.state.words.words.text)
        assertEquals(
            "Match this layout",
            desk.composers.drafts[desk.chat]
                .words.text,
        )
        waitFor { desk.drafts.texts.keys == setOf(desk.chat) }
        chat = desk.chat
        rule.waitForIdle()
        rule.onNodeWithText("Match this layout").assertIsDisplayed()
    }

    @Test
    fun aMessageWaitsForItsFiles() {
        desk.workspace.isTaking.value = false
        attach("spec.md")
        type("Read this first")
        waitFor { tiles.singleOrNull()?.state is TileState.Uploading }
        desk.session.asked = "question:1"
        tap("Send")
        // It doesn't answer what comes later.
        desk.session.asked = "question:2"
        assertEquals(SendLook.Waits, composer.look.value.send)
        assertTrue(desk.session.sent.isEmpty())
        // The person has moved on in the meantime.
        chat = desk.address("other")
        rule.waitForIdle()
        assertEquals("nobody else keeps the workspace connected", 1, desk.stays)
        desk.workspace.isTaking.value = true
        waitFor { desk.session.sent.isNotEmpty() }
        waitFor { desk.stays == 0 }
        assertEquals(listOf("question:1"), desk.session.answered)
        val sent =
            desk.session.sent
                .single()
                .first
        assertEquals("Read this first", sent.words.text)
        assertEquals(".context/attachments/spec.md", (sent.tiles.single().state as TileState.Ready).path)
        assertEquals(Draft(), desk.composers.drafts[desk.chat])
    }

    @Test
    fun aWaitingSendKeepsTheAgentModelAndModeOfItsTap() {
        desk.workspace.isTaking.value = false
        attach("guide.md")
        type("Keep these settings")
        waitFor { tiles.singleOrNull()?.state is TileState.Uploading }
        onMain { composer.choosePlan(true) }
        val atSend = checkNotNull(composer.look.value.agent.choice)
        assertTrue(atSend.isPlan)
        tap("Send")
        type(" and a later thought")
        onMain {
            composer.choose(atSend.copy(agent = "codex", model = "gpt", permissionMode = "bypass"))
        }
        desk.workspace.isTaking.value = true
        waitFor { desk.session.sent.isNotEmpty() }
        assertEquals(
            "Keep these settings",
            desk.session.sent
                .single()
                .first.words.text,
        )
        assertEquals(" and a later thought", composer.state.words.words.text)
        assertEquals(
            atSend,
            desk.session.sent
                .single()
                .second,
        )
    }

    private fun awaitEdit(ready: () -> Boolean) {
        rule.waitUntil(WAIT) {
            rule.waitForIdle()
            ready()
        }
    }

    @Test
    fun anEditWaitsForUnknownSizesAndAcceptsAnEmptyFile() {
        val saved = mutableListOf<Draft>()
        onMain { composer.edit(MessageToChange("m1", Draft(Words("First")), onSave = { _, _, _ -> true })) }
        onMain {
            // A second edit takes over before the first collector finishes.
            composer.edit(
                MessageToChange("m1", Draft(Words("Read")), onSave = { draft, _, _ ->
                    saved += draft
                    true
                }),
            )
            composer.add(
                listOf(
                    desk.other.offer(notes, "notes.txt", "text/plain", null),
                    desk.other.offer(byteArrayOf(), "empty.txt", "text/plain", null),
                ),
            )
        }
        awaitEdit { tiles.size == 2 && tiles.all { it.state is TileState.Ready } }
        assertArrayEquals(notes, desk.workspace.files["notes.txt"])
        assertArrayEquals(byteArrayOf(), desk.workspace.files["empty.txt"])
        onMain { composer.send() }
        awaitEdit { saved.isNotEmpty() }
        assertEquals(listOf(26L, 0L), saved.single().tiles.map { (it.content as TileContent.File).size })
    }

    private val notes = "Nobody said how long it is".encodeToByteArray()

    private fun heldEdit(
        inSession: Boolean,
        restore: (Draft, (Draft) -> Unit) -> Unit,
    ): List<Draft> {
        val saved = mutableListOf<Draft>()

        fun edit(message: Draft) {
            composer.edit(
                MessageToChange(
                    "m1",
                    message,
                    isInSession = inSession,
                    restorable = true,
                    onSave = { draft, _, _ ->
                        saved += draft
                        true
                    },
                ),
            )
        }

        desk.other.gate = CountDownLatch(1)
        try {
            onMain {
                edit(Draft(Words("Read")))
                composer.add(listOf(desk.other.offer(notes, "notes.txt", "text/plain", null)))
            }
            awaitEdit { desk.other.opened.isNotEmpty() && names == listOf("notes.txt") }
            assertTrue(desk.workspace.files.isEmpty())
            onMain { chat = null }
            onMain { chat = desk.chat }
            awaitEdit { composer.look.value.agent.choice != null }
            val revision = runBlocking { checkNotNull(composer.savedRevision()) }
            restore(revision.message, ::edit)
        } finally {
            desk.other.gate.countDown()
        }
        return saved
    }

    private fun checkEdit(saved: List<Draft>) {
        awaitEdit { tiles.singleOrNull()?.state is TileState.Ready }
        val file = tiles.single().content as TileContent.File
        assertArrayEquals(notes, File(file.place).readBytes())
        assertArrayEquals(notes, desk.workspace.files[file.name])
        assertEquals(26L, file.size)
        onMain { composer.send() }
        awaitEdit { saved.isNotEmpty() }
        assertEquals(
            26L,
            (
                saved
                    .single()
                    .tiles
                    .single()
                    .content as TileContent.File
            ).size,
        )
        assertEquals("Read again", saved.single().words.text)
    }

    @Test
    fun aRestoredEditReceivesTheFinishedCopy() {
        val saved =
            heldEdit(inSession = true) { message, edit ->
                onMain { edit(message) }
                type(" again")
            }
        checkEdit(saved)
    }

    @Test
    fun aCopyCanFinishWhileWaitingToRestoreAQueuedEdit() {
        val saved =
            heldEdit(inSession = false) { message, edit ->
                desk.other.gate.countDown()
                awaitEdit {
                    desk.composers.intake.coming.value
                        .isEmpty()
                }
                onMain { edit(message) }
                type(" again")
            }
        checkEdit(saved)
    }

    @Test
    fun aRestoredEditCanWaitForTheCopyAfterLeaving() {
        val saved =
            heldEdit(inSession = true) { message, edit ->
                onMain { edit(message) }
                onMain { composer.send() }
                awaitEdit { composer.look.value.send == SendLook.Waits }
                onMain { chat = null }
            }
        awaitEdit { saved.isNotEmpty() }
        assertArrayEquals(notes, desk.workspace.files["notes.txt"])
        assertEquals(
            26L,
            (
                saved
                    .single()
                    .tiles
                    .single()
                    .content as TileContent.File
            ).size,
        )
    }

    @Test
    fun aRestoredEditCanRemoveTheCopyAndUndo() {
        val saved =
            heldEdit(inSession = true) { message, edit ->
                onMain { edit(message) }
                onMain { composer.remove(message.tiles.single().id) }
                type(" again")
            }
        awaitEdit {
            desk.composers.intake.coming.value
                .isEmpty()
        }
        assertTrue(tiles.isEmpty())
        assertTrue(desk.workspace.files.isEmpty())
        onMain { composer.undoRemove() }
        checkEdit(saved)
    }

    @Test
    fun anOldCopyCannotReplaceALaterEditOfTheSameMessage() {
        val saved =
            heldEdit(inSession = true) { message, edit ->
                onMain { edit(message) }
                onMain { edit(Draft(Words("Later"))) }
            }
        awaitEdit {
            desk.composers.intake.coming.value
                .isEmpty()
        }
        onMain { composer.send() }
        awaitEdit { saved.isNotEmpty() }
        assertEquals("Later", saved.single().words.text)
        assertTrue(saved.single().tiles.isEmpty())
        assertTrue(desk.workspace.files.isEmpty())
    }

    @Test
    fun whatArrivesIsTheCopy() {
        val photo = photo()
        onMain {
            composer.add(
                listOf(
                    // Its place is taken out, so the copy is another file than the one that was given.
                    desk.other.offer(photo, "berlin.jpg", "image/jpeg"),
                    // Written again under another name. What is in it doesn't matter for that.
                    desk.other.offer(photo, "live.heic", "image/heic"),
                    desk.other.offer("Nobody said how long it is".encodeToByteArray(), "notes.txt", "text/plain", null),
                ),
            )
        }
        waitFor { tiles.size == 3 && tiles.all { it.state is TileState.Ready } }
        assertEquals(listOf("berlin.jpg", "live.jpg", "notes.txt"), names)
        assertEquals(names.toSet(), desk.workspace.files.keys)
        for (tile in tiles) {
            val file = tile.content as TileContent.File
            val copy = File(file.place).readBytes()
            assertEquals(file.name, copy.size.toLong(), file.size)
            assertArrayEquals(file.name, copy, desk.workspace.files[file.name])
        }
    }

    @Test
    fun aCopyFinishesInTheNewChatAndIsReleasedOnlyAfterItsMessage() {
        val next = desk.address("next")
        desk.other.gate = CountDownLatch(1)
        onMain { composer.add(listOf(desk.other.offer(photo(), "live.heic", "image/heic"))) }
        waitFor { tiles.size == 1 }
        val id = tiles.single().id
        onMain {
            desk.session.news.value = SessionNews(agent = "claude")
            val agent = checkNotNull(composer.look.value.agent.choice)
            composer.choose(agent.copy(agent = "codex", model = "gpt"))
        }
        waitFor { next in desk.composers.drafts.all.value }
        onMain {
            chat = next
        }
        desk.other.gate.countDown()
        waitFor { tiles.singleOrNull()?.state is TileState.Ready }
        val tile = tiles.single()
        val file = tile.content as TileContent.File
        assertEquals(id, tile.id)
        assertEquals("live.jpg", file.name)
        assertEquals(Draft(), desk.composers.drafts[desk.chat])
        val copy = File(file.place)
        assertArrayEquals(copy.readBytes(), desk.workspace.files[file.name])
        onMain { composer.send() }
        waitFor { desk.session.sent.size == 1 }
        onMain {
            desk.composers.letGo(
                desk.session.sent
                    .single()
                    .first,
            )
        }
        waitFor { !copy.exists() }
    }

    @Test
    fun aTileThatWentBeforeItsCopyWasThereComesBackWhole() {
        desk.other.gate = CountDownLatch(1)
        onMain { composer.add(listOf(desk.other.offer(photo(), "live.heic", "image/heic"))) }
        waitFor { tiles.size == 1 }
        onMain { composer.remove(tiles.single().id) }
        desk.other.gate.countDown()
        waitFor {
            desk.composers.intake.coming.value
                .isEmpty()
        }
        onMain { composer.undoRemove() }
        waitFor { tiles.singleOrNull()?.state is TileState.Ready }
        assertEquals(listOf("live.jpg"), names)
        val copy = File((tiles.single().content as TileContent.File).place).readBytes()
        assertArrayEquals(copy, desk.workspace.files["live.jpg"])
    }

    @Test
    fun waitingCanBeStopped() {
        desk.workspace.isTaking.value = false
        attach("spec.md")
        waitFor { tiles.singleOrNull()?.state is TileState.Uploading }
        onMain { composer.send() }
        assertEquals(SendLook.Waits, composer.look.value.send)
        onMain { composer.send() }
        assertEquals(SendLook.On, composer.look.value.send)
        desk.workspace.isTaking.value = true
        waitFor { tiles.single().state is TileState.Ready }
        assertTrue(desk.session.sent.isEmpty())
    }

    @Test
    fun aSleepingWorkspaceIsStartedForAnUpload() {
        desk.workspace.state.value = LinkState.Asleep
        attach("spec.md")
        waitFor {
            tiles.size == 1 &&
                desk.composers.intake.coming.value
                    .isEmpty()
        }
        onMain { composer.send() }
        assertEquals(listOf("start"), desk.session.done)
        desk.workspace.state.value = LinkState.Open
        waitFor { desk.session.sent.size == 1 }
    }

    @Test
    fun aWorkspaceThatFallsAsleepLaterIsStartedToo() {
        desk.workspace.state.value = LinkState.Opening
        attach("spec.md")
        waitFor {
            tiles.size == 1 &&
                desk.composers.intake.coming.value
                    .isEmpty()
        }
        onMain { composer.send() }
        assertEquals(emptyList<String>(), desk.session.done)
        onMain { desk.workspace.state.value = LinkState.Asleep }
        waitFor { desk.session.done == listOf("start") }
        onMain { desk.workspace.state.value = LinkState.Open }
        waitFor { desk.session.sent.size == 1 }
        onMain { desk.workspace.state.value = LinkState.Asleep }
        assertEquals("nothing waits any more", listOf("start"), desk.session.done)
    }

    /** Whoever stops the workspace after the tap on Send, on another device too, has the last word. */
    @Test
    fun aLaterStopKeepsTheMessageOnThePhone() {
        desk.workspace.isTaking.value = false
        attach("spec.md")
        type("Read this first")
        waitFor { tiles.singleOrNull()?.state is TileState.Uploading }
        onMain { composer.send() }
        assertEquals(SendLook.Waits, composer.look.value.send)
        onMain { desk.workspace.state.value = LinkState.Asleep }
        staysAsADraft()
        waitFor { desk.stays == 0 }

        // Someone starts it again. The file goes up, but the message is still the person's to send.
        desk.workspace.isTaking.value = true
        onMain { desk.workspace.state.value = LinkState.Open }
        waitFor { tiles.single().state is TileState.Ready }
        staysAsADraft()
        assertEquals("nobody asked for a start", emptyList<String>(), desk.session.done)
        onMain { composer.send() }
        assertEquals(listOf("Read this first"), desk.session.words)
    }

    @Test
    fun aStopWhileTheWorkspaceStartsCountsToo() {
        desk.workspace.state.value = LinkState.Asleep
        attach("spec.md")
        type("Read this first")
        waitFor {
            tiles.size == 1 &&
                desk.composers.intake.coming.value
                    .isEmpty()
        }
        onMain { composer.send() }
        assertEquals(listOf("start"), desk.session.done)
        onMain { desk.workspace.state.value = LinkState.Opening }
        assertEquals(SendLook.Waits, composer.look.value.send)
        onMain { desk.workspace.state.value = LinkState.Asleep }
        staysAsADraft()
        assertEquals("a tap starts it once", listOf("start"), desk.session.done)

        onMain { composer.send() }
        assertEquals("the next tap starts it again", listOf("start", "start"), desk.session.done)
        onMain { desk.workspace.state.value = LinkState.Open }
        waitFor { desk.session.words == listOf("Read this first") }
    }

    private fun staysAsADraft() {
        rule.waitForIdle()
        assertEquals(SendLook.On, composer.look.value.send)
        assertEquals("Read this first", composer.state.words.words.text)
        assertEquals(listOf("spec.md"), names)
        assertTrue(desk.session.sent.isEmpty())
    }

    @Test
    fun aTileComesBack() {
        attach("spec.md")
        attach("notes.txt")
        waitFor { tiles.size == 2 && tiles.all { it.state is TileState.Ready } }
        val all = tiles
        onMain { composer.remove(all.first().id) }
        assertEquals(ComposerNotice.Removed, composer.look.value.notice)
        assertEquals(all.drop(1), tiles)
        rule.onNodeWithText("Undo", useUnmergedTree = true).performClick()
        waitFor { tiles == all }
        assertNull(composer.look.value.notice)
        assertTrue(File((all.first().content as TileContent.File).place).exists())
    }

    @Test
    fun photosStayWhenTheKeyboardComesBackByItself() {
        assumeTrue(photos != null)
        val requests = mutableListOf<String>()
        keyboardForTest =
            object : SoftwareKeyboardController {
                override fun show() {
                    requests += "show"
                }

                override fun hide() {
                    requests += "hide"
                }
            }
        rule.onNodeWithText("Send follow up").performClick()
        rule.tellKeyboard(true, 600)
        val window = openPhotos()
        rule.tellKeyboard(false)
        val close = rule.onNodeWithContentDescription("Close")
        val before = close.getUnclippedBoundsInRoot()
        val first = picture("one.png")
        onMain { window.tap(first) }
        waitFor { tiles.singleOrNull()?.state is TileState.Ready }
        assertEquals(before, close.getUnclippedBoundsInRoot())
        requests.clear()
        repeat(3) {
            rule.tellKeyboard(true, 600)
            rule.tellKeyboard(false)
        }
        assertTrue(window.isOpen)
        assertEquals(before, close.getUnclippedBoundsInRoot())
        assertEquals(listOf("hide"), requests)
        val second = picture("two.png")
        onMain { window.tap(second) }
        waitFor { names == listOf("one.png", "two.png") && tiles.all { it.state is TileState.Ready } }
        assertEquals(listOf("hide"), requests)
        rule.tellKeyboard(true, 600)
        rule.tellKeyboard(false)
        assertEquals(listOf("hide", "hide"), requests)
        assertTrue(window.isOpen)
        assertEquals(before, close.getUnclippedBoundsInRoot())
        onMain { window.tap(second) }
        waitFor { names == listOf("one.png") }
        repeat(2) {
            rule.tellKeyboard(true, 600)
            rule.tellKeyboard(false)
        }
        assertEquals(listOf("hide", "hide", "hide"), requests)
        assertTrue(window.isOpen)
        assertEquals(before, close.getUnclippedBoundsInRoot())
        rule.onNode(hasSetTextAction()).performTouchInput { click() }
        rule.waitForIdle()
        assertFalse(composer.state.hasPhotos)
        assertTrue(composer.state.isFocused)
        assertEquals("show", requests.last())
        rule.tellKeyboard(true, 600)
        waitFor { !window.isOpen }
        requests.clear()
        tap("Remove one.png")
        waitFor { tiles.isEmpty() }
        rule.waitForIdle()
        assertTrue(requests.isEmpty())
    }

    @Test
    fun threeQuickPhotosStayInOrderWithThePanelOpen() {
        assumeTrue(photos != null)
        val window = openPhotos()
        val files = listOf("one.jpg", "two.jpg", "three.jpg")
        val bytes = photo()
        val pictures = files.map { desk.other.offer(bytes, it, "image/jpeg").uri }
        onMain { pictures.forEach(window::tap) }
        waitFor { names.size == 3 && tiles.all { it.state is TileState.Ready } }
        assertEquals(files, names)
        assertEquals(pictures, window.chosen)
        assertTrue(window.isOpen)
        assertTrue(composer.state.hasPhotos)
    }

    @Test
    fun aPhotoGivenBackByTheFieldLosesItsNumber() {
        assumeTrue(photos != null)
        val window = openPhotos()
        val (one, two) = listOf("one.png", "two.png").map(::picture)
        onMain { window.tap(one) }
        onMain { window.tap(two) }
        waitFor { names == listOf("one.png", "two.png") && tiles.all { it.state is TileState.Ready } }
        tap("Remove one.png")
        waitFor { window.takenBack == listOf(one) }
        assertEquals(listOf(two), window.chosen)
        // The window has told of it, and still nothing is lost.
        onMain { composer.undoRemove() }
        assertEquals(listOf("one.png", "two.png"), names)
        SystemClock.sleep(200)
        assertTrue(File((tiles.first().content as TileContent.File).place).exists())
        onMain { window.tap(one) }
        SystemClock.sleep(200)
        rule.waitForIdle()
        assertEquals("it stands there already", listOf("one.png", "two.png"), names)
        onMain { window.tap(one) }
        waitFor { names == listOf("two.png") }
    }

    @Test
    fun thePhotosKnowWhatStandsInTheField() {
        assumeTrue(photos != null)
        val window = openPhotos()
        val (one, two) = listOf("one.png", "two.png").map(::picture)
        onMain { window.tap(one) }
        onMain { window.tap(two) }
        waitFor { names.size == 2 }
        tap("Close")
        waitFor { !window.isOpen }
        attach("spec.md")
        tap("Remove one.png")
        openPhotos()
        assertEquals("a file has no place there", listOf(two), window.looks.preSelectedUris)
        onMain { composer.send() }
        waitFor { window.takenBack.isNotEmpty() }
        assertEquals(emptyList<Uri>(), window.chosen)
    }

    @Test
    fun aSecondTapCanBeFasterThanTheFirst() {
        assumeTrue(photos != null)
        val window = openPhotos()
        val photo = picture("one.png")
        rule.runOnUiThread {
            window.tap(photo)
            window.tap(photo)
        }
        attach("spec.md")
        waitFor { names.isNotEmpty() && "one.png" !in names }
        assertEquals(listOf("spec.md"), names)
    }

    @Test
    fun aPictureIsEnoughForAMessage() {
        onMain { composer.take(checkNotNull(shared(sharedPicture())).received) }
        waitFor { tiles.singleOrNull()?.state is TileState.Ready }
        assertEquals(SendLook.On, composer.look.value.send)
        tap("Send")
        val sent =
            desk.session.sent
                .single()
                .first
        assertEquals("", sent.words.text)
        assertEquals("rows.png", (sent.tiles.single().content as TileContent.File).name)
        assertEquals(emptyList<Tile>(), tiles)
    }

    @Test
    fun aPictureIsPastedOrComesFromTheKeyboard() {
        type("See ")
        onMain {
            rule.activity.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip(picture("copied.png")))
        }
        rule.onNode(hasSetTextAction()).performSemanticsAction(SemanticsActions.PasteText)
        waitFor { names == listOf("copied.png") }
        val screenshot = clip(picture("screenshot.png"))
        rule.runOnUiThread {
            val keyboard = checkNotNull(view.onCreateInputConnection(EditorInfo()))
            keyboard.commitContent(InputContentInfo(screenshot.getItemAt(0).uri, screenshot.description), 0, null)
        }
        waitFor { names == listOf("copied.png", "screenshot.png") }
        assertEquals("See ", composer.state.words.words.text)
    }

    @Test
    fun aBigFileKeepsTheAppRunning() {
        grantUploadNotifications()
        desk.workspace.isTaking.value = false
        onMain { composer.add(listOf(desk.other.offer(ByteArray(11_000_000), "film-of-home.mp4", "video/mp4"))) }
        waitFor(20_000) { composer.look.value.takesLong }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val job =
                rule.activity
                    .getSystemService(JobScheduler::class.java)
                    .allPendingJobs
                    .single()
            assertTrue(job.isUserInitiated)
            assertEquals("build.zeros.composer.intake.UploadJob", job.service.className)
        }
        // The network is gone for a moment while another app is in front.
        onMain { desk.workspace.state.value = LinkState.Opening }
        waitFor { tiles.single().state == TileState.Waiting }
        SystemClock.sleep(2_000)
        rule.waitForIdle()
        assertTrue(composer.look.value.takesLong)
        // Nothing goes on by itself once the workspace sleeps.
        onMain { desk.workspace.state.value = LinkState.Asleep }
        waitFor { !composer.look.value.takesLong }
        onMain { desk.workspace.state.value = LinkState.Open }
        waitFor { composer.look.value.takesLong }
        onMain { composer.remove(tiles.single().id) }
        waitFor { !composer.look.value.takesLong }
    }

    @Test
    fun aFailedUploadBlocksSendUntilItIsTriedAgain() {
        desk.workspace.isBroken = true
        attach("spec.md")
        val id = { tiles.single().id }
        waitFor {
            tiles.size == 1 &&
                desk.composers.intake.coming.value
                    .isEmpty()
        }
        waitFor(40_000) { tiles.single().state == TileState.Failed }
        assertEquals(SendLook.Off, composer.look.value.send)
        desk.workspace.isBroken = false
        onMain { composer.retry(id()) }
        waitFor { tiles.single().state is TileState.Ready }
        assertEquals(SendLook.On, composer.look.value.send)
    }

    @Test
    fun aWaitingMessageIsChanged() {
        type("My own words")
        val saved = mutableListOf<Draft>()
        onMain {
            composer.edit(
                MessageToChange("m1", Draft(Words("Run it")), onSave = { draft, _, _ ->
                    saved += draft
                    true
                }),
            )
        }
        assertTrue(composer.look.value.isChanging)
        rule.onNodeWithText("Run it").assertIsDisplayed()
        type(" again")
        assertEquals(
            "My own words",
            desk.composers.drafts[desk.chat]
                .words.text,
        )
        onMain { composer.send() }
        assertEquals("Run it again", saved.single().words.written)
        assertEquals("My own words", composer.state.words.words.text)
        assertTrue(desk.session.sent.isEmpty())
    }

    @Test
    fun changingIsLeft() {
        type("My own words")
        var stopped = 0
        val message =
            MessageToChange("m1", Draft(Words("Run it")), onSave = { _, _, _ -> true }, onStop = { stopped++ })
        onMain { composer.edit(message) }
        type(" twice")
        onMain { composer.stopChanging() }
        assertEquals("My own words", composer.state.words.words.text)
        assertEquals(1, stopped)
    }

    @Test
    fun aMessageThatWaitsGoesWhileAnotherOneIsChanged() {
        desk.workspace.isTaking.value = false
        attach("spec.md")
        type("Read this first")
        waitFor { tiles.singleOrNull()?.state is TileState.Uploading }
        onMain { composer.send() }
        val saved = mutableListOf<Draft>()
        onMain {
            composer.edit(
                MessageToChange("m1", Draft(Words("Run it")), onSave = { draft, _, _ ->
                    saved += draft
                    true
                }),
            )
        }
        assertEquals("the one that is changed doesn't wait", SendLook.On, composer.look.value.send)
        desk.workspace.isTaking.value = true
        waitFor { desk.session.sent.isNotEmpty() }
        assertEquals(listOf("Read this first"), desk.session.words)
        assertTrue(saved.isEmpty())
        assertTrue(composer.look.value.isChanging)
        assertEquals("Run it", composer.state.words.words.text)
        onMain { composer.send() }
        assertEquals("Run it", saved.single().words.text)
        assertEquals("", composer.state.words.words.text)
    }

    @Test
    fun aTurnedPhoneKeepsAChange() {
        type("My own words")
        val done = mutableListOf<String>()
        val message =
            MessageToChange(
                "m1",
                Draft(Words("Run it")),
                onSave = { draft, _, _ ->
                    done += draft.words.text
                    true
                },
                onStop = { done += "stopped" },
            )
        onMain { composer.edit(message) }
        type(" twice")
        turning.isTurned = true
        chat = null
        rule.waitForIdle()
        turning.isTurned = false
        chat = desk.chat
        rule.waitForIdle()
        assertTrue(composer.look.value.isChanging)
        assertEquals("Run it twice", composer.state.words.words.text)
        assertEquals(emptyList<String>(), done)
        onMain { composer.send() }
        assertEquals(listOf("Run it twice"), done)
        assertEquals("My own words", composer.state.words.words.text)
    }

    @Test
    fun aChangeThatWaitsForItsFilesIsSavedAfterTheChatIsLeft() {
        desk.workspace.isTaking.value = false
        val done = mutableListOf<String>()
        val message =
            MessageToChange(
                "m1",
                Draft(Words("Read this")),
                onSave = { draft, _, _ ->
                    done += "${draft.words.text} with ${draft.tiles.size}"
                    true
                },
                onStop = { done += "stopped" },
            )
        onMain { composer.edit(message) }
        attach("spec.md")
        waitFor { tiles.singleOrNull()?.state is TileState.Uploading }
        onMain { composer.send() }
        chat = desk.address("other")
        rule.waitForIdle()
        SystemClock.sleep(6_000)
        rule.waitForIdle()
        assertEquals(emptyList<String>(), done)

        // Whoever comes back in the meantime finds it as it was.
        chat = desk.chat
        rule.waitForIdle()
        assertTrue(composer.look.value.isChanging)
        assertEquals(SendLook.Waits, composer.look.value.send)
        chat = desk.address("other")
        rule.waitForIdle()
        desk.workspace.isTaking.value = true
        waitFor { done.isNotEmpty() }
        assertEquals(listOf("Read this with 1"), done)
        chat = desk.chat
        rule.waitForIdle()
        assertFalse(composer.look.value.isChanging)
        assertEquals("", composer.state.words.words.text)
    }

    @Test
    fun aChangeThatNobodyGoesOnWithStops() {
        var stopped = 0
        val message =
            MessageToChange("m1", Draft(Words("Run it")), onSave = { _, _, _ -> true }, onStop = { stopped++ })
        onMain { composer.edit(message) }
        turning.isTurned = true
        chat = desk.address("other")
        rule.waitForIdle()
        assertEquals(0, stopped)
        waitFor(20_000) { stopped == 1 }
        chat = desk.chat
        rule.waitForIdle()
        assertFalse(composer.look.value.isChanging)
    }

    @Test
    fun aTileOfAnotherMessageStaysThere() {
        attach("spec.md")
        waitFor { tiles.singleOrNull()?.state is TileState.Ready }
        val spec = tiles.single()
        onMain { composer.send() }
        onMain {
            composer.edit(
                MessageToChange("m1", Draft(tiles = listOf(spec)), onSave = { _, _, _ -> true }),
            )
        }
        onMain { composer.remove(spec.id) }
        assertEquals(ComposerNotice.Removed, composer.look.value.notice)
        onMain { composer.stopChanging() }
        assertNull(composer.look.value.notice)
        onMain { composer.undoRemove() }
        assertEquals(emptyList<Tile>(), tiles)
        // The message has it as before, for good.
        SystemClock.sleep(11_000)
        rule.waitForIdle()
        assertTrue(File((spec.content as TileContent.File).place).exists())

        onMain {
            composer.edit(
                MessageToChange("m1", Draft(Words("Read"), listOf(spec)), onSave = { _, _, _ -> true }),
            )
        }
        onMain { composer.remove(spec.id) }
        onMain { composer.send() }
        waitFor { !File((spec.content as TileContent.File).place).exists() }
    }

    @Test
    fun aTileThatWentTwiceStillComesBack() {
        attach("spec.md")
        waitFor { tiles.singleOrNull()?.state is TileState.Ready }
        val spec = tiles.single()
        onMain { composer.remove(spec.id) }
        onMain { composer.undoRemove() }
        SystemClock.sleep(6_000)
        onMain { composer.remove(spec.id) }
        SystemClock.sleep(6_000)
        rule.waitForIdle()
        // Later than ten seconds after the first time.
        onMain { composer.undoRemove() }
        assertEquals(listOf(spec), tiles)
        assertTrue(File((spec.content as TileContent.File).place).exists())
    }

    @Test
    fun whatWasSaidGoesBehindWhatWasWrittenSince() {
        onMain { composer.dictation.start() }
        desk.ears.hear(Heard.Ready, Heard.Words("Run the tests", isSure = true))
        waitFor { (composer.dictation.state.value as? DictationState.On)?.sure == "Run the tests" }
        val lastWords = Job()
        desk.ears.lastWords = lastWords
        chat = null
        rule.waitForIdle()
        chat = desk.chat
        rule.waitForIdle()
        type("Wait.")
        lastWords.complete()
        waitFor { composer.state.words.words.text == "Wait. Run the tests" }
    }

    @Test
    fun aMenuGoesWithItsTile() {
        desk.workspace.isTaking.value = false
        attach("spec.md")
        waitFor { tiles.singleOrNull()?.state is TileState.Uploading }
        onMain { composer.send() }
        rule.onAllNodesWithContentDescription("spec.md", substring = true)[0].performTouchInput { longClick() }
        waitFor { composer.state.isCovered }
        desk.workspace.isTaking.value = true
        waitFor { desk.session.sent.isNotEmpty() }
        waitFor { !composer.state.isCovered }
    }

    @Test
    fun aLongTextBecomesATile() {
        type("See ")
        onMain { composer.take(shared("line of a log\n".repeat(400))) }
        waitFor { tiles.singleOrNull()?.state is TileState.Ready }
        onMain { composer.take(shared("this")) }
        assertEquals("See this", composer.state.words.words.text)
    }

    @Test
    fun commandsActAtOnce() {
        type("/compact")
        onMain { composer.send() }
        assertEquals(listOf("compact"), desk.session.done)
        assertEquals("", composer.state.words.words.text)
        type("/plan")
        onMain { composer.send() }
        assertTrue(
            composer.look.value.agent.choice
                ?.isPlan == true,
        )
        assertTrue(desk.session.sent.isEmpty())
    }

    @Test
    fun backClosesTheListBeforeTheChat() {
        type("@")
        assertTrue(composer.look.value.list != null)
        rule.pressBack()
        assertNull(composer.look.value.list)
        assertEquals("@", composer.state.words.words.text)
        assertTrue(composer.state.isFocused)
        rule.pressBack()
        assertFalse(composer.state.isFocused)
        assertFalse(rule.activity.onBackPressedDispatcher.hasEnabledCallbacks())
    }

    @Test
    fun theAgentSaysHowFullTheChatIs() {
        onMain { desk.session.news.value = SessionNews(agent = "claude", compact = CompactLook.Ready) }
        waitFor { desk.workspace.frames.subscriptionCount.value > 0 }
        val update = """{"sessionUpdate":"usage_update","used":9,"size":10}"""
        val said = """{"chatId":"easing","notification":{"update":$update}}"""
        val frame = LinkFrame("AGENT_SESSION_UPDATE", Json.parseToJsonElement(said).jsonObject)
        onMain { desk.workspace.frames.tryEmit(frame) }
        onMain { composer.showContext() }
        assertTrue(composer.state.isCovered)
        rule.onNodeWithText("9 of 10 tokens").assertIsDisplayed()

        rule.onNodeWithText("Compact now").performClick()
        assertEquals(listOf("compact"), desk.session.done)
        onMain {
            desk.session.news.value =
                desk.session.news.value
                    .copy(stop = StopLook.Ready)
        }
        rule.onNodeWithText("Compact now").assertIsNotEnabled()
    }

    @Test
    fun theToolsAreThoseOfTheRunningAgent() {
        onMain { composer.choose(checkNotNull(composer.look.value.agent.choice).copy(agent = "codex")) }
        type("/mcp")
        onMain { composer.send() }
        rule.onNodeWithText("Connected tools").assertIsDisplayed()
        assertTrue(composer.look.value.tools.waitsForAgent)

        onMain { desk.session.news.value = SessionNews(agent = "codex") }
        waitFor {
            composer.look.value.tools.tools
                ?.map { it.name } == listOf("Linear")
        }
        rule.onNodeWithText("Linear").assertIsDisplayed()
    }

    @Test
    fun anotherAgentStartsANewChat() {
        onMain { desk.session.news.value = SessionNews(agent = "claude") }
        val codex = checkNotNull(composer.look.value.agent.choice).copy(agent = "codex", model = "gpt", effort = null)
        onMain { composer.choose(codex) }
        assertEquals(listOf("new chat codex gpt"), desk.session.done)
        assertEquals(
            "claude",
            composer.look.value.agent.choice
                ?.agent,
        )
    }

    @Test
    fun aNewChatRunsWithWhatWasChosenForIt() {
        val codex = checkNotNull(composer.look.value.agent.choice).copy(agent = "codex", model = "gpt", effort = null)
        onMain { desk.composers.begin(desk.address("new"), codex) }
        onMain { chat = desk.address("new") }
        assertEquals(
            "codex",
            composer.look.value.agent.choice
                ?.agent,
        )
    }

    @Test
    fun theAgentIsStopped() {
        onMain { desk.session.news.value = SessionNews(stop = StopLook.Ready) }
        tap("Stop the agent")
        assertEquals(listOf("stop"), desk.session.done)
        assertEquals(StopLook.Stopping, composer.look.value.stop)
    }

    @Test
    fun nothingIsSentWhileNoOtherMessageCanWait() {
        type("One more thing")
        assertEquals(SendLook.On, composer.look.value.send)
        onMain { desk.session.news.value = SessionNews(isFull = true) }
        waitFor { composer.look.value.send == SendLook.Off }
        onMain { composer.send() }
        assertEquals(emptyList<String>(), desk.session.done)
        rule.onNodeWithText("One more thing").assertIsDisplayed()
        // Also not in the place of another one of the session, because it waits like all others.
        val other = Draft(Words("Something else"))
        onMain {
            composer.edit(
                MessageToChange("m1", other, isInSession = true, onSave = { _, _, _ -> true }),
            )
        }
        assertEquals(SendLook.Off, composer.look.value.send)
        onMain { composer.edit(MessageToChange("m2", other, onSave = { _, _, _ -> true })) }
        waitFor { composer.look.value.send == SendLook.On }
        onMain { composer.stopChanging() }
        onMain { desk.session.news.value = SessionNews() }
        waitFor { composer.look.value.send == SendLook.On }
    }

    @Test
    fun theFieldComesBackAfterTheAppWasClosed() {
        attach("spec.md")
        type("Read this")
        waitFor { tiles.singleOrNull()?.state is TileState.Ready }
        waitFor {
            desk.drafts.texts.values
                .singleOrNull()
                ?.contains("Read this") == true
        }
        val kept = desk.drafts.texts.toMap()
        chat = null
        rule.waitForIdle()
        val old = desk
        rule.runOnUiThread { desk = FakeDesk(rule.activity, old.folder, FakeDrafts(kept)) }
        chat = desk.chat
        waitFor { composer.look.value.tiles.size == 1 }
        rule.onNodeWithText("Read this").assertIsDisplayed()
        assertTrue(File((tiles.single().content as TileContent.File).place).exists())
        rule.runOnUiThread { old.close() }
    }

    /** The app starts again with a [kept] draft, which takes a moment to be read. */
    @Test
    fun reviewSlowRestore() {
        val saved = ComposerSamples.comment.content as TileContent.Comment
        val drafts = startAgain(Draft(Words("keep"), listOf(Tile("earlier", saved))))
        onMain { assertTrue(desk.composers.attach(desk.chat, saved)) }
        onMain { drafts.isRead.value = true }
        waitFor { composer.state.words.words.text == "keep" }
        assertEquals(
            1,
            desk.composers.drafts[desk.chat]
                .tiles.size,
        )
    }

    @Test
    fun reviewSentBeforeAdding() {
        desk.workspace.isTaking.value = false
        attach("spec.md")
        type("Read this first")
        waitFor { tiles.singleOrNull()?.state is TileState.Uploading }
        tap("Send")
        assertEquals(SendLook.Waits, composer.look.value.send)
        onMain { desk.composers.attach(desk.chat, ComposerSamples.comment.content as TileContent.Comment) }
        desk.workspace.isTaking.value = true
        waitFor { desk.session.sent.isNotEmpty() }
        assertEquals(
            1,
            desk.session.sent
                .single()
                .first.tiles.size,
        )
        waitFor { tiles.singleOrNull()?.content is TileContent.Comment }
    }

    @Test
    fun reviewUpdatedDuringUpload() {
        desk.workspace.isTaking.value = false
        attach("spec.md")
        val initial = ComposerSamples.comment.content as TileContent.Comment
        val edited = initial.copy(text = "Edited")
        onMain { desk.composers.attach(desk.chat, initial) }
        waitFor { tiles.any { it.state is TileState.Uploading } }
        tap("Send")
        onMain { desk.composers.attach(desk.chat, edited) }
        desk.workspace.isTaking.value = true
        waitFor { desk.session.sent.isNotEmpty() }
        val sent =
            desk.session.sent
                .single()
                .first.tiles
        assertEquals(initial, sent.single { it.content is TileContent.Comment }.content)
        waitFor { tiles.singleOrNull()?.content == edited }
    }

    @Test
    fun reviewSameRepositoryWithDifferentCase() {
        val tile = ComposerSamples.comment.content as TileContent.Comment
        val source = CommentSource("org/Repo", 42, "first")
        onMain { desk.composers.attach(desk.chat, tile.copy(source = source)) }
        onMain {
            desk.composers.attach(
                desk.chat,
                tile.copy(source = source.copy(repository = "org/repo", document = "second")),
            )
        }
        assertEquals(
            1,
            desk.composers.drafts[desk.chat]
                .tiles.size,
        )
    }

    private fun startAgain(kept: Draft): FakeDrafts {
        val drafts = FakeDrafts(mapOf(desk.chat to WireJson.encodeToString(kept)))
        drafts.isRead.value = false
        chat = null
        rule.waitForIdle()
        val old = desk
        rule.runOnUiThread { desk = FakeDesk(rule.activity, old.folder, drafts) }
        chat = desk.chat
        waitFor { composer.look.value.agent.choice != null }
        rule.runOnUiThread { old.close() }
        return drafts
    }

    @Test
    fun whatIsTypedBeforeTheDraftWasReadGoesBehindIt() {
        val drafts = startAgain(Draft(Words("Saved yesterday")))
        type("New today")
        onMain { drafts.isRead.value = true }
        waitFor { composer.state.words.words.text == "Saved yesterday\nNew today" }
        type(".")
        waitFor { drafts.texts[desk.chat]?.contains("Saved yesterday\\nNew today.") == true }
    }

    @Test
    fun whoeverLeavesBeforeTheDraftWasReadLosesNothing() {
        val drafts = startAgain(Draft(Words("Saved yesterday")))
        type("New today")
        chat = null
        rule.waitForIdle()
        onMain { drafts.isRead.value = true }
        waitFor { drafts.texts[desk.chat]?.contains("Saved yesterday\\nNew today") == true }
    }

    @Test
    fun theCopiesOfAMessageThatArrivedGo() {
        attach("spec.md")
        attach("notes.txt")
        waitFor { tiles.size == 2 && tiles.all { it.state is TileState.Ready } }
        val (spec, notes) = tiles
        val copies = tiles.map { File((it.content as TileContent.File).place) }
        tap("Send")
        val sent =
            desk.session.sent
                .single()
                .first
        // One of them is in the field once more.
        onMain {
            composer.edit(
                MessageToChange("m1", Draft(tiles = listOf(notes)), onSave = { _, _, _ -> true }),
            )
        }
        assertTrue(copies.all { it.exists() })
        onMain { desk.composers.letGo(sent) }
        waitFor { !copies.first().exists() }
        assertTrue(copies.last().exists())
        assertEquals(sent.tiles.first().id, spec.id)
    }

    @Test
    fun theCopiesOfMessagesThatWaitStayWhenTheAppStarts() {
        attach("spec.md")
        attach("notes.txt")
        waitFor { tiles.size == 2 && tiles.all { it.state is TileState.Ready } }
        val copies = tiles.map { File((it.content as TileContent.File).place) }
        val waits = Draft(tiles = tiles.take(1))
        chat = null
        rule.waitForIdle()
        rule.runOnUiThread {
            desk.close()
            desk = FakeDesk(rule.activity, desk.folder, waiting = listOf(waits))
        }
        waitFor { !copies.last().exists() }
        assertTrue(copies.first().exists())
    }

    /** With the place where it was taken, which is Berlin. */
    private fun photo(): ByteArray {
        val file = rule.activity.cacheDir.resolve("photo.jpg")
        file.outputStream().use { createBitmap(80, 60).compress(Bitmap.CompressFormat.JPEG, 90, it) }
        ExifInterface(file.path).apply {
            setAttribute(ExifInterface.TAG_GPS_LATITUDE, "52/1,31/1,12/1")
            setAttribute(ExifInterface.TAG_GPS_LATITUDE_REF, "N")
            setAttribute(ExifInterface.TAG_GPS_LONGITUDE, "13/1,24/1,18/1")
            setAttribute(ExifInterface.TAG_GPS_LONGITUDE_REF, "E")
            saveAttributes()
        }
        return file.readBytes().also { file.delete() }
    }

    private companion object {
        const val WAIT = 20_000L
    }
}

/** The activity of the test, which can be about to come back turned. */
private class TurningActivity(
    base: Activity,
) : Activity() {
    var isTurned = false

    init {
        attachBaseContext(base)
    }

    override fun isChangingConfigurations(): Boolean = isTurned
}
