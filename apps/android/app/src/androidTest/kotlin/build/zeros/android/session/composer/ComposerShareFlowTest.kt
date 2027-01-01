package build.zeros.android.session.composer

import android.content.Intent
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextInputSelection
import androidx.compose.ui.text.TextRange
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.composer.Composer
import build.zeros.composer.ComposerProblem
import build.zeros.composer.MessageToChange
import build.zeros.composer.above.ComposerAbove
import build.zeros.composer.field.ComposerField
import build.zeros.composer.intake.Received
import build.zeros.composer.intake.Source
import build.zeros.composer.intake.shared
import build.zeros.composer.rememberComposer
import build.zeros.composer.share.Sharing
import build.zeros.composer.share.address
import build.zeros.composer.share.shareTarget
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.Draft
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Words
import build.zeros.core.composer.written
import build.zeros.design.ZerosTheme
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.job
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CountDownLatch

/** From the chat a person picks to its field, where everything waits and nothing is sent: frames 32 and 33. */
@RunWith(AndroidJUnit4::class)
class ComposerShareFlowTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private lateinit var desk: FakeDesk
    private var composer: Composer? = null
    private var chat by mutableStateOf<ChatAddress?>(null)

    @Before
    fun open() {
        desk = FakeDesk(rule.activity)
        rule.setContent {
            ZerosTheme {
                Box(Modifier.fillMaxSize(), Alignment.BottomCenter) { chat?.let { Field(it) } }
            }
        }
    }

    @Composable
    private fun Field(chat: ChatAddress) {
        val composer = rememberComposer(desk.composers, chat, desk.link, desk.place, desk.session)
        this.composer = composer
        val look by composer.look.collectAsState()
        Column {
            ComposerAbove(look, composer, composer.dictation)
            ComposerField(look, composer.state, composer, composer.dictation)
        }
    }

    @After
    fun close(): Unit = rule.runOnUiThread { desk.close() }

    private fun received(
        vararg files: Source,
        text: String? = null,
    ): Received {
        val intent =
            Intent(Intent.ACTION_SEND_MULTIPLE)
                .putExtra(Intent.EXTRA_STREAM, ArrayList(files.map { it.uri }))
                .putExtra(Intent.EXTRA_TEXT, text)
        return checkNotNull(shared(intent)).received
    }

    private fun screenshot(): Source {
        val picture = File(ComposerSamples(rule.activity).screenshot)
        return desk.other.offer(picture.readBytes(), "Screenshot.png", "image/png")
    }

    private fun onMain(action: () -> Unit) {
        rule.runOnUiThread(action)
        rule.waitForIdle()
    }

    /** Lets time go by for everything that isn't drawn, too. */
    private fun waitFor(what: () -> Boolean) =
        rule.waitUntil(WAIT) {
            SystemClock.sleep(50)
            rule.waitForIdle()
            what()
        }

    private val field get() = checkNotNull(composer)
    private val tiles get() = field.look.value.tiles
    private val draft get() = desk.composers.drafts[desk.chat]
    private val saved get() = desk.drafts.texts[desk.chat].orEmpty()
    private val coming get() = desk.composers.intake.coming.value

    @Test
    fun aPictureAndWordsWaitInTheField() {
        onMain { desk.composers.share(received(screenshot(), text = "Why do they jump?"), desk.chat) }
        chat = desk.chat
        waitFor { tiles.singleOrNull()?.state is TileState.Ready }
        val file = tiles.single().content as TileContent.File
        assertEquals("Screenshot.png", file.name)
        assertTrue(File(file.place).exists())
        assertNotNull("it shows itself", file.preview)
        rule.onNodeWithText("Why do they jump?").assertIsDisplayed()
        assertTrue("a person can write on", field.state.isFocused)
        assertTrue(desk.session.sent.isEmpty())
        chat = null
        waitFor { saved.let { "Screenshot.png" in it && "Why do they jump?" in it } }
        chat = desk.chat
        rule.onNodeWithText("Why do they jump?").assertIsDisplayed()
        assertEquals(file, tiles.single().content)
        assertFalse("nobody asked for the keyboard this time", field.state.isFocused)
    }

    @Test
    fun nobodyHasToOpenTheField() {
        onMain { desk.composers.drafts.change(desk.chat) { it.copy(words = it.words.copy(text = "Look")) } }
        onMain { desk.composers.share(received(screenshot(), text = "https://zeros.build"), desk.chat) }
        onMain { desk.composers.share(received(text = "line of a log\n".repeat(400)), desk.chat) }
        waitFor { draft.tiles.size == 2 && coming.isEmpty() }
        assertEquals("Look\nhttps://zeros.build", draft.words.text)
        assertEquals(1, draft.tiles.count { it.content is TileContent.PastedText })
        assertTrue("it goes up once the workspace is open", draft.tiles.all { it.state == TileState.Waiting })
    }

    @Test
    fun theOpenFieldGetsItToo() {
        chat = desk.chat
        rule.waitForIdle()
        onMain { field.state.write() }
        rule.onNode(hasSetTextAction()).performTextInput("Look at this")
        rule.onNode(hasSetTextAction()).performTextInputSelection(TextRange(4))
        onMain { desk.composers.share(received(screenshot(), text = "https://zeros.build"), desk.chat) }
        waitFor { tiles.singleOrNull()?.state is TileState.Ready }
        assertEquals("Look at this\nhttps://zeros.build", field.state.words.words.text)
        assertEquals("Look at this\nhttps://zeros.build", draft.words.text)
        assertTrue(desk.session.sent.isEmpty())
    }

    @Test
    fun aMessageThatIsBeingChangedStaysAsItIs() {
        chat = desk.chat
        rule.waitForIdle()
        val changed = mutableListOf<Draft>()
        val message =
            MessageToChange("m1", Draft(Words("Run it")), onSave = { draft, _, _ ->
                changed += draft
                true
            })
        onMain { field.edit(message) }
        onMain { desk.composers.share(received(screenshot(), text = "Why do they jump?"), desk.chat) }
        waitFor { draft.words.text == "Why do they jump?" && draft.tiles.size == 1 && coming.isEmpty() }
        rule.onNodeWithText("Run it").assertIsDisplayed()
        assertTrue(tiles.isEmpty())
        onMain { field.send() }
        assertEquals("Run it", changed.single().words.written)
        assertTrue(changed.single().tiles.isEmpty())
        rule.onNodeWithText("Why do they jump?").assertIsDisplayed()
        waitFor { tiles.singleOrNull()?.state is TileState.Ready }
        assertTrue(desk.session.sent.isEmpty())
    }

    @Test
    fun anAbandonedChooserReleasesOnlyItsOwnFiles() {
        val other = desk.other
        val app = HoldingApp(rule.activity, other)
        val owner = MainScope()
        val earlier = Sharing(app, owner, other.resolver)
        val later = Sharing(app, desk.scope, other.resolver)
        val first = other.offer(byteArrayOf(1), "one.txt", "text/plain")
        val both = other.offer(byteArrayOf(2), "two.txt", "text/plain")
        onMain {
            earlier.take(received(first, both))
            later.take(received(both))
        }
        try {
            assertEquals(setOf(first.uri, both.uri), other.held.toSet())
            onMain { owner.cancel() }
            waitFor { owner.coroutineContext.job.isCompleted }
            assertEquals(setOf(both.uri), other.held.toSet())
        } finally {
            onMain {
                owner.cancel()
                earlier.close()
                later.close()
            }
        }
        assertTrue(other.held.isEmpty())
    }

    @Test
    fun aChosenFileOutlivesTheChooser() {
        val other = desk.other
        val owner = MainScope()
        val sharing = Sharing(HoldingApp(rule.activity, other), owner, other.resolver)
        val file = other.offer(byteArrayOf(1), "one.txt", "text/plain")
        val chosen =
            rule.runOnIdle {
                sharing.take(received(file))
                requireNotNull(sharing.release())
            }
        chosen.use {
            onMain { owner.cancel() }
            waitFor { owner.coroutineContext.job.isCompleted }
            assertEquals(setOf(file.uri), other.held.toSet())
        }
        assertTrue(other.held.isEmpty())
    }

    /** Android takes the files back from a screen that ends, and that may be right after the tap on the chat. */
    @Test
    fun whoGoesStraightBackLosesNoFile() {
        val other = desk.other
        val app = HoldingApp(rule.activity, other)
        desk.close()
        desk = FakeDesk(app, other = other)
        val sharing = Sharing(app, desk.scope, other.resolver)
        val files = Array(40) { other.offer("$it".encodeToByteArray(), "$it.txt", "text/plain") }
        onMain { sharing.take(received(*files)) }
        waitFor {
            sharing.look.value
                ?.files
                ?.none { it.isComing } == true
        }
        other.gate = CountDownLatch(1)
        onMain {
            sharing.give(desk.chat, desk.composers)
            other.isUnwilling = true
        }
        try {
            waitFor { other.opened.isNotEmpty() }
            assertEquals(files.map { it.uri }.toSet(), other.held.toSet())
        } finally {
            other.gate.countDown()
        }
        waitFor { draft.tiles.size == files.size && coming.isEmpty() }
        assertTrue(draft.tiles.all { it.state == TileState.Waiting })
        draft.tiles.forEachIndexed { index, tile ->
            val file = tile.content as TileContent.File
            assertEquals("$index.txt", file.name)
            assertEquals("$index", File(file.place).readText())
        }
        waitFor { other.held.isEmpty() }
    }

    @Test
    fun theFieldSaysWhatDidNotFit() {
        val files = Array(101) { desk.other.offer("$it".encodeToByteArray(), "$it.txt", "text/plain") }
        onMain { desk.composers.share(received(*files), desk.chat) }
        waitFor { draft.tiles.size == 100 }
        chat = desk.chat
        waitFor { field.look.value.problem == ComposerProblem.LeftOut(1) }
        onMain { field.closeProblem() }
        assertNull(field.look.value.problem)
    }

    @Test
    fun aCommentSharesTheLimitWithFilesAndAnUpdateKeepsItsPlace() {
        val files = Array(99) { desk.other.offer("$it".encodeToByteArray(), "$it.txt", "text/plain") }
        onMain { desk.composers.share(received(*files), desk.chat) }
        waitFor { draft.tiles.size == 99 }
        chat = desk.chat
        val comment = ComposerSamples.comment.content as TileContent.Comment
        onMain { assertTrue(desk.composers.attach(desk.chat, comment)) }
        val id = draft.tiles.last().id
        onMain { assertTrue(desk.composers.attach(desk.chat, comment.copy(text = "edited"))) }
        assertEquals(id, draft.tiles.last().id)
        assertEquals("edited", (draft.tiles.last().content as TileContent.Comment).text)
        onMain { assertFalse(desk.composers.attach(desk.chat, comment.copy(id = "another"))) }
        waitFor { field.look.value.problem == ComposerProblem.LeftOut(1) }
        assertEquals(100, draft.tiles.size)
    }

    @Test
    fun whatWasSharedWaitsForAChat() {
        val sharing = Sharing(rule.activity, desk.scope, desk.other.resolver)
        val zip = desk.other.offer(byteArrayOf(1), "app.zip", "application/zip")
        onMain { sharing.take(received(screenshot(), zip, text = "Look")) }
        waitFor { sharing.look.value?.let { look -> look.files.size == 2 && look.files.none { it.isComing } } == true }
        val (picture, packed) = checkNotNull(sharing.look.value).files
        val file = picture.tile.content as TileContent.File
        assertEquals("Screenshot.png", file.name)
        assertEquals("image/png", file.mimeType)
        assertTrue(file.size > 0)
        assertNotNull(picture.picture)
        assertEquals(TileState.NotAllowed, packed.tile.state)
        assertEquals("Look", sharing.look.value?.text)
        assertTrue("nothing is copied before there is a chat", desk.folder.list().isNullOrEmpty())
        onMain { sharing.give(desk.chat, desk.composers) }
        assertNull(sharing.look.value)
        waitFor { draft.tiles.size == 2 && draft.words.text == "Look" }
    }

    @Test
    fun whatIsClosedGoesNowhere() {
        val sharing = Sharing(rule.activity, desk.scope, desk.other.resolver)
        onMain { sharing.take(received(text = "Look")) }
        assertEquals("Look", sharing.look.value?.text)
        onMain { sharing.close() }
        onMain { sharing.give(desk.chat, desk.composers) }
        assertNull(sharing.look.value)
        assertTrue(draft.isEmpty)
    }

    @Test
    fun theShareWindowGivesTheChatBack() {
        val target = desk.chat.shareTarget("Easing on the desktop")
        val intent = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "Look")
        assertNull(shared(intent)?.address)
        assertEquals(desk.chat, shared(intent.putExtra(Intent.EXTRA_SHORTCUT_ID, target.chat))?.address)
        assertNull(shared(intent.putExtra(Intent.EXTRA_SHORTCUT_ID, "moon/o/w/c"))?.address)
        assertNull(shared(intent.putExtra(Intent.EXTRA_SHORTCUT_ID, "cloud/o//c"))?.address)
    }

    private companion object {
        const val WAIT = 20_000L
    }
}
