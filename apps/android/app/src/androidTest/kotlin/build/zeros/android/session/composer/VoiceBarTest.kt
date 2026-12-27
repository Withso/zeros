package build.zeros.android.session.composer

import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.useAppWindow
import build.zeros.composer.voice.DictationState
import build.zeros.composer.voice.DictationState.On.Step
import build.zeros.composer.voice.VoiceBar
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The bar while a person speaks: frames 76 and 78. */
@RunWith(AndroidJUnit4::class)
class VoiceBarTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private var state by mutableStateOf(DictationState.On())
    private var before by mutableStateOf("")
    private var after by mutableStateOf("")
    private var hasTile by mutableStateOf(false)
    private val done = mutableListOf<String>()

    @Before
    fun show() {
        rule.useAppWindow()
        rule.setContent {
            ZerosTheme {
                Column(Modifier.fillMaxSize().background(ZerosColors.bg1), Arrangement.Bottom) {
                    VoiceBar(
                        state = state,
                        onThrowAway = { done += "throw away" },
                        onDone = { done += "done" },
                        modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 4.dp),
                        before = before,
                        after = after,
                    ) {
                        if (hasTile) {
                            Box(
                                Modifier
                                    .padding(start = 12.dp, top = 12.dp, end = 12.dp)
                                    .size(64.dp)
                                    .background(ZerosColors.bg4, RoundedCornerShape(12.dp)),
                            )
                        }
                    }
                }
            }
        }
    }

    private fun save(name: String) = Screenshots.save(rule.onRoot().captureToImage().asAndroidBitmap(), name)

    private fun layout(words: SemanticsNode): TextLayoutResult {
        val layouts = mutableListOf<TextLayoutResult>()
        assertEquals(true, words.config[SemanticsActions.GetTextLayoutResult].action?.invoke(layouts))
        return layouts.single()
    }

    /** The words that the phone isn't sure of, as they are drawn. */
    private fun grey(words: SemanticsNodeInteraction): String {
        val text = layout(words.fetchSemanticsNode()).layoutInput.text
        return text.spanStyles
            .filter { it.item.color == ZerosColors.fg3 }
            .joinToString("|") { text.substring(it.start, it.end) }
    }

    @Test
    fun wordsAppearWhileOneSpeaks() {
        state =
            DictationState.On(
                Step.Listening,
                "Yes, switch them, and make the timing match the",
                "desk top",
                ComposerSamples.voice,
                7,
            )
        val words = rule.onNodeWithText("Yes, switch them, and make the timing match the desk top")
        words.assertIsDisplayed().assertHeightIsEqualTo(48.dp)
        assertEquals("desk top", grey(words))
        rule.onNodeWithText("0:07").assertIsDisplayed()
        rule.onNodeWithContentDescription("Your voice").assertIsDisplayed()
        rule.onNodeWithContentDescription("Done").performClick()
        rule.onNodeWithContentDescription("Throw away").performClick()
        assertEquals(listOf("done", "throw away"), done)
    }

    @Test
    fun whatWasWrittenStays() {
        before = "Match this layout, and keep our colours. "
        hasTile = true
        state = DictationState.On(Step.Listening, "", "And the rows should", ComposerSamples.voice, 3)
        val words = rule.onNodeWithText("Match this layout, and keep our colours. And the rows should")
        assertEquals("And the rows should", grey(words))
    }

    @Test
    fun wordsGoToTheCursor() {
        before = "Keep"
        after = "and the rows."
        state = DictationState.On(Step.Listening, "our", "colours")
        assertEquals("colours ", grey(rule.onNodeWithText("Keep our colours and the rows.")))
    }

    @Test
    fun theFieldSaysWhenToSpeak() {
        rule.onNodeWithText("Getting ready…").assertIsDisplayed()
        save("composer-076-starting")
        state = state.copy(step = Step.Listening)
        rule.onNodeWithText("Listening…").assertIsDisplayed()
        save("composer-076-listening")
    }

    @Test
    fun theLastWordsCanTakeAMoment() {
        state = DictationState.On(Step.Finishing, "Yes, switch them", "", ComposerSamples.voice, 65)
        rule.onNodeWithContentDescription("Finishing").assertIsDisplayed()
        rule.onNodeWithContentDescription("Done").assertDoesNotExist()
        rule.onNodeWithText("1:05").assertIsDisplayed()
        save("composer-076-finishing")
    }

    @Test
    fun aLongMessageShowsTheNewWords() {
        before = "All of this was here before. ".repeat(20)
        state = DictationState.On(Step.Listening, "And this", "is new", ComposerSamples.voice, 125)
        after = " And this comes after it.".repeat(20)
        rule.waitForIdle()
        save("composer-076-long")
        val node = rule.onNodeWithText("is new", substring = true).fetchSemanticsNode()
        val layout = layout(node)
        val line = layout.getLineForOffset(layout.layoutInput.text.indexOf("is new"))
        val lines = node.positionInRoot.y
        val seen = node.boundsInRoot
        assertTrue("from the top", lines + layout.getLineTop(line) >= seen.top - 1)
        assertTrue("to the bottom", lines + layout.getLineBottom(line) <= seen.bottom + 1)
    }
}
