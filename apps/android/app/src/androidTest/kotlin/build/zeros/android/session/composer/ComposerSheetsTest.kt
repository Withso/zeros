package build.zeros.android.session.composer

import androidx.activity.ComponentActivity
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasProgressBarRangeInfo
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.composer.over.CompactLook
import build.zeros.composer.over.ContextLook
import build.zeros.core.composer.ChatTools
import build.zeros.core.composer.ConnectedTool
import build.zeros.core.composer.ContextUse
import build.zeros.core.composer.PlanLimits
import build.zeros.design.ZerosColors
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Duration

/** Composer 73 and 74: what the agent may use, and how full the chat is. */
@RunWith(AndroidJUnit4::class)
class ComposerSheetsTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val sheets by lazy { OpenedSheets(ComposerScreen(rule)) }

    @Before
    fun show() = sheets.screen.show()

    private fun tap(text: String) {
        rule.onNodeWithText(text).performClick()
        rule.waitForIdle()
    }

    private fun hasRole(role: Role) = SemanticsMatcher.expectValue(SemanticsProperties.Role, role)

    @Test
    fun connectedTools() {
        sheets.tools()

        sheets.screen.save(73)

        rule.onNodeWithText("Linear").assert(hasRole(Role.Switch)).assertIsOn()
        rule.onNodeWithText("Sentry").assert(hasRole(Role.Switch)).assertIsOff()
        rule.onNodeWithText("Built in").assert(hasRole(Role.Switch)).assertIsOn()
        rule.onNodeWithText("For this chat only. New ones are added in Zeros on the Mac.").assertIsDisplayed()
        tap("Linear")
        tap("Sentry")
        assertEquals(listOf("switch linear false", "switch sentry true"), sheets.done)
    }

    @Test
    fun signInAgain() {
        sheets.tools()

        rule.onNodeWithText("Figma").assert(hasRole(Role.Button))
        tap("Needs you to sign in")
        rule
            .onNodeWithContentDescription("Figma")
            .assert(hasRole(Role.Switch))
            .assertIsOn()
            .performClick()
        assertEquals(listOf("sign in figma", "switch figma false"), sheets.done)

        sheets.tools(canSignIn = false)
        rule.onNodeWithText("Needs you to sign in").assert(hasRole(Role.Switch))
    }

    @Test
    fun onlyToRead() {
        sheets.tools(ChatTools.State(OpenedSheets.sampleTools.map { it.copy(canSwitch = false) }), canSignIn = false)

        rule.onAllNodes(isToggleable()).assertCountEquals(0)
        rule.onNodeWithText("Linear").assertHasNoClickAction()
        rule.onNodeWithText("New ones are added in Zeros on the Mac.").assertIsDisplayed()
        sheets.screen.save("composer-073-read")
    }

    @Test
    fun everyState() {
        val states = ConnectedTool.State.entries
        sheets.tools(ChatTools.State(states.map { ConnectedTool(it.name, "Tool ${it.ordinal}", it) }))

        val words =
            listOf(
                "Connected",
                "Built in",
                "Connecting",
                "Starts on first use",
                "Needs you to sign in",
                "Couldn’t connect",
            ) +
                listOf("Not verified", "Off", "Off for this repository")
        words.forEach { rule.onNodeWithText(it).assertExists() }
        rule.onNodeWithText("Tool ${states.lastIndex}").assertExists()
        sheets.screen.save("composer-073-states")
    }

    @Test
    fun toolsThatAreNotThere() {
        sheets.tools(ChatTools.State(isLoading = true))
        rule.onNodeWithContentDescription("Loading").assertIsDisplayed()
        sheets.screen.save("composer-073-loading")

        sheets.tools(ChatTools.State(waitsForAgent = true))
        rule.onNodeWithText("Send a message to see the tools").assertIsDisplayed()
        sheets.screen.save("composer-073-waiting")

        sheets.tools(ChatTools.State(emptyList()))
        rule.onNodeWithText("No tools yet. Add them in Zeros on the Mac.").assertIsDisplayed()

        sheets.tools(ChatTools.State(hasFailed = true))
        rule.onNodeWithText("Couldn’t load tools").assertIsDisplayed()
        sheets.screen.save("composer-073-failed")
        tap("Try again")
        assertEquals(listOf("try again"), sheets.done)

        sheets.tools(ChatTools.State(OpenedSheets.sampleTools, hasFailed = true))
        rule.onNodeWithText("Linear").assertIsDisplayed()
        rule.onNodeWithText("Try again").assertIsDisplayed()
    }

    @Test
    fun contextAndLimits() {
        sheets.context()

        sheets.screen.save(74)

        rule.onNodeWithText("This chat").assert(hasProgressBarRangeInfo(ProgressBarRangeInfo(.62f, 0f..1f)))
        rule.onNodeWithText("Weekly limit").assert(hasProgressBarRangeInfo(ProgressBarRangeInfo(.31f, 0f..1f)))
        rule.onNodeWithText("Compact now").assert(hasRole(Role.Button)).assertIsEnabled()
        tap("Compact now")
        assertEquals(listOf("compact"), sheets.done)
        rule.onNodeWithContentDescription("Close").performClick()
        rule.waitForIdle()
        rule.onNodeWithText("This chat").assertDoesNotExist()
    }

    @Test
    fun compacting() {
        val chat = OpenedSheets.sampleContext.copy(plan = null)
        sheets.context(chat.copy(compact = CompactLook.Waits))
        rule.onNodeWithText("Compact now").assertIsNotEnabled()
        rule.onNodeWithText("Weekly limit").assertDoesNotExist()
        sheets.screen.save("composer-074-chat")

        sheets.context(chat.copy(compact = CompactLook.Running))
        rule.onNodeWithText("Compact now").assertIsNotEnabled()

        sheets.context(chat.copy(compact = CompactLook.Failed))
        rule.onNodeWithText("Couldn’t compact").assertIsDisplayed()
        sheets.screen.save("composer-074-failed")
        tap("Try again")
        assertEquals(listOf("compact"), sheets.done)

        sheets.context(chat.copy(compact = null))
        rule.onNodeWithText("Compact now").assertDoesNotExist()
    }

    @Test
    fun contextThatIsNotKnown() {
        sheets.context(ContextLook())
        rule.onNodeWithText("Send a message to see how full this chat is").assertIsDisplayed()
        sheets.screen.save("composer-074-empty")

        sheets.context(ContextLook(ContextUse(124_000, null)))
        rule.onNodeWithText("124,000 tokens").assertIsDisplayed()
        rule.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.ProgressBarRangeInfo)).assertCountEquals(0)
    }

    @Test
    fun aBarWarnsNearItsEnd() {
        val colors =
            listOf(159_000L, 160_000L, 189_000L, 190_000L, 210_000L).map { used ->
                sheets.context(ContextLook(ContextUse(used, 200_000)))
                barColor()
            }

        val yellow = ZerosColors.yellowText
        assertEquals(listOf(ZerosColors.fg1, yellow, yellow, ZerosColors.redText, ZerosColors.redText), colors)
    }

    private fun barColor(): Color {
        val picture = rule.onNodeWithText("This chat").captureToImage().toPixelMap()
        val scale = picture.width / 412f
        return picture[(40 * scale).toInt(), picture.height - (11 * scale).toInt()]
    }

    @Test
    fun bigLetters() {
        val many =
            ConnectedTool.State.entries.map { ConnectedTool(it.name, "Tool ${it.ordinal}", it, canSwitch = true) }
        sheets.tools(ChatTools.State(many))
        sheets.letters = 1.8f
        rule.onNodeWithText("Tool ${many.lastIndex}").performScrollTo().assertIsDisplayed()
        sheets.screen.save("composer-073-big")

        sheets.context()
        rule.onNodeWithText("Weekly limit").performScrollTo().assertIsDisplayed()
        sheets.screen.save("composer-074-big")
    }

    @Test
    fun whenALimitIsBack() {
        fun limit(hours: Long) = PlanLimits.Limit(PlanLimits.Kind.Week, .5f, OpenedSheets.NOW + Duration.ofHours(hours))
        val moments = listOf(23L to "Back at 11:00 AM", 24L to "Back on Friday", 168L to "Back on January 8")
        for ((hours, words) in moments) {
            sheets.context(ContextLook(plan = PlanLimits("Claude Max", listOf(limit(hours)))))
            rule.onNodeWithText(words).assertIsDisplayed()
        }

        sheets.context(ContextLook(plan = PlanLimits("Claude Max", listOf(limit(-1)))))
        rule.onNodeWithText("Weekly limit").assertIsDisplayed()
        rule.onNodeWithText("Back", substring = true).assertDoesNotExist()
    }
}
