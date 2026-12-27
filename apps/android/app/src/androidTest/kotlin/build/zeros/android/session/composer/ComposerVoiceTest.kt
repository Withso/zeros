package build.zeros.android.session.composer

import android.Manifest
import android.content.pm.PackageManager
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.SessionSamples
import build.zeros.composer.Composer
import build.zeros.composer.SendLook
import build.zeros.composer.field.ComposerField
import build.zeros.composer.rememberComposer
import build.zeros.composer.voice.DictationState
import build.zeros.composer.voice.DictationState.On.Step
import build.zeros.composer.voice.Heard
import build.zeros.core.composer.EditedWords
import build.zeros.core.composer.Words
import build.zeros.design.ZerosTheme
import build.zeros.session.SessionFrame
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Composer 75 to 78: speaking in the place of the field, and the words that come back into it. */
@RunWith(AndroidJUnit4::class)
class ComposerVoiceTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val windows by lazy { FakeWindows(rule.activity) }
    private var desk: FakeDesk? = null
    private lateinit var composer: Composer

    /** The session with the real microphone button, and with ears that hear what the test says. */
    private fun open(words: String = "") {
        val desk = FakeDesk(rule.activity).also { this.desk = it }
        rule.setContent {
            CompositionLocalProvider(LocalActivityResultRegistryOwner provides windows) {
                ZerosTheme {
                    composer = rememberComposer(desk.composers, desk.chat, desk.link, desk.place, desk.session)
                    val look by composer.look.collectAsState()
                    SessionFrame(
                        title = SessionSamples.title,
                        onBack = {},
                        onSessions = null,
                        onMore = null,
                        isCovered = false,
                        field = { ComposerField(look, composer.state, composer, composer.dictation) },
                    ) {}
                }
            }
        }
        rule.runOnUiThread { composer.state.words.show(Words(words)) }
        rule.waitForIdle()
    }

    @After
    fun close(): Unit = rule.runOnUiThread { desk?.close() }

    private fun field() = rule.onNode(hasSetTextAction())

    private fun tap(name: String) {
        rule.onNodeWithContentDescription(name).performClick()
        rule.waitForIdle()
    }

    private fun hear(vararg heard: Heard) {
        rule.runOnUiThread { desk?.ears?.hear(*heard) }
        rule.waitForIdle()
    }

    /** Lets time go by for everything that isn't drawn, too. */
    private fun waitFor(what: () -> Boolean) =
        rule.waitUntil(timeoutMillis = 20_000) {
            SystemClock.sleep(50)
            rule.waitForIdle()
            what()
        }

    private val said get() = composer.state.words.edited
    private val step get() = (composer.look.value.dictation as? DictationState.On)?.step

    private fun allowMicrophone() {
        windows.allows = true
        tap("Dictate")
        waitFor { step == Step.Starting }
        hear(Heard.Ready)
        waitFor { step == Step.Listening }
    }

    @Test
    fun theMicrophoneIsAskedForAfterTheFirstTap() {
        val right = Manifest.permission.RECORD_AUDIO
        assumeTrue(
            "a person said yes before",
            rule.activity.checkSelfPermission(right) == PackageManager.PERMISSION_DENIED,
        )
        open()
        assertEquals("never before the tap", emptyList<String?>(), windows.opened)
        windows.allows = true
        tap("Dictate")
        assertEquals(listOf<String?>(right), windows.opened)
        rule.onNodeWithText("Getting ready…").assertIsDisplayed()
        field().assertDoesNotExist()
    }

    @Test
    fun wordsArriveWithTheCursor() {
        open()
        allowMicrophone()
        hear(
            Heard.Words("Yes, switch them", isSure = true),
            Heard.Words("and make the timing match the desk", isSure = false),
        )
        waitFor { (composer.look.value.dictation as? DictationState.On)?.guess?.isNotEmpty() == true }
        rule.onNodeWithText("Yes, switch them and make the timing match the desk").assertIsDisplayed()
        assertEquals("nothing is written yet", "", said.words.text)
        tap("Done")
        waitFor { composer.state.isFocused }
        val words = "Yes, switch them and make the timing match the desk"
        assertEquals(EditedWords(Words(words), words.length), said)
        field().assertIsFocused()
        waitFor { composer.look.value.send == SendLook.On }
        assertTrue("nothing is sent by itself", desk?.session?.sent.isNullOrEmpty())
    }

    @Test
    fun theyGoWhereTheCursorWas() {
        open("Match this layout and the rows")
        rule.runOnUiThread { composer.state.write() }
        waitFor { composer.state.isFocused }
        rule.runOnUiThread { composer.state.words.show(said.copy(start = 17, end = 17)) }
        allowMicrophone()
        assertFalse("the keyboard has gone", composer.state.isFocused)
        hear(Heard.Words("keep our colours", isSure = true))
        tap("Done")
        waitFor { composer.state.isFocused }
        assertEquals("Match this layout keep our colours and the rows", said.words.text)
        assertEquals("Match this layout keep our colours".length, said.start)
    }

    @Test
    fun onlyWhatWasSaidIsThrownAway() {
        open(ComposerSamples.MATCH)
        allowMicrophone()
        hear(Heard.Words("And the rows should", isSure = false))
        waitFor { (composer.look.value.dictation as? DictationState.On)?.guess == "And the rows should" }
        tap("Throw away")
        rule.onNodeWithText(ComposerSamples.MATCH).assertIsDisplayed()
        assertEquals(ComposerSamples.MATCH, said.words.text)
        assertEquals(SendLook.On, composer.look.value.send)
    }

    @Test
    fun theVoiceStandsWhereTheFieldWas() {
        val screen = ComposerScreen(rule)
        val look = screen.look
        screen.show()
        val sure = "Yes, switch them, and make the timing match the"
        screen.rest(
            look.copy(dictation = DictationState.On(Step.Listening, sure, "desk top", ComposerSamples.voice, 7)),
        )
        screen.save(76)
        screen.write("Yes, switch them, and make the timing match the desktop.", look.copy(send = SendLook.On))
        screen.save(77)
        val rows = DictationState.On(Step.Listening, "", "And the rows should", ComposerSamples.voice, 3)
        val before = Words("${ComposerSamples.MATCH}. ")
        screen.rest(look.copy(tiles = listOf(screen.samples.shot()), dictation = rows), before)
        // The picture of the tile comes from its file.
        Thread.sleep(150)
        screen.save(78)
        rule.onNodeWithContentDescription("Remove Screenshot").performClick()
        assertEquals(listOf("remove shot"), screen.actions.done)
    }
}
