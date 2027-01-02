package build.zeros.android.session.above

import android.content.res.Configuration
import android.text.format.DateFormat
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.assertInk
import build.zeros.android.session.SessionSamples
import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.FieldValue
import build.zeros.core.asks.FieldValue.Chosen
import build.zeros.core.asks.FieldValue.Words
import build.zeros.core.asks.FieldValue.Yes
import build.zeros.core.asks.Form
import build.zeros.core.asks.Form.Field
import build.zeros.core.asks.Form.Input
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.turns.Working
import build.zeros.design.ZerosColors
import build.zeros.session.above.AboveMenu
import build.zeros.session.above.AskDrafts
import build.zeros.session.above.FormCard
import build.zeros.session.above.FormDraft
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.time.OffsetTime
import java.util.Locale

/** The form of a connected tool, Session 50, and every kind of field. */
@RunWith(AndroidJUnit4::class)
class FormCardTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val stage by lazy { AboveStage(compose, SessionSamples.writing) }
    private val answers = mutableListOf<Answer>()
    private var retries = 0
    private var delivery by mutableStateOf<Delivery>(Delivery.Waiting)

    @Before
    fun open() = stage.open()

    private fun show(
        ask: Form,
        draft: FormDraft = FormDraft(ask),
        count: Int = 1,
        delivery: Delivery = Delivery.Waiting,
    ): FormDraft {
        answers.clear()
        retries = 0
        this.delivery = delivery
        val menu = AboveMenu()
        stage.show(menu = menu) {
            val waiting = WaitingAsk(ask, this@FormCardTest.delivery, NOW)
            FormCard(waiting, count, draft, { answers += it }, { retries++ }, menu)
        }
        return draft
    }

    private fun send(vararg values: Pair<String, FieldValue>) {
        stage.press("Send")
        assertEquals(listOf(Answer.Values(values.toMap())), answers)
    }

    private fun field(name: String) =
        compose.onNode(hasSetTextAction() and SemanticsMatcher.expectValue(SemanticsProperties.HintText, name))

    @Test
    fun toolSecretsAnnounceTheRequirementWithoutTheValue() {
        val text = Input.Text(null, false, true)
        val first = Field("one", "First", null, true, text, isSecret = true)
        val second = Field("two", "Second", null, false, text, isSecret = true)
        show(ISSUE.copy(fields = listOf(first, second)))
        compose.onAllNodes(hasText("Key or password"), useUnmergedTree = true).assertCountEquals(2)
        stage.screenshot("card-private-fields")
        for ((name, requirement) in listOf("First" to "Required", "Second" to "Optional")) {
            val required = SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, requirement)
            field(name).assert(required).performTextReplacement("Private value")
            field(name).assert(required)
            val exposed =
                SemanticsMatcher("exposes private input") { node ->
                    node.config.any { "Private value" in it.value.toString() }
                }
            compose.onAllNodes(exposed, useUnmergedTree = true).assertCountEquals(0)
        }
    }

    @Test
    fun emptyToolValuesAnnounceTheirRequirement() {
        val fields =
            listOf(
                Field("day", "Day", null, true, Input.Text(null, false, true, "date")),
                Field("at", "Time", null, false, Input.Text(null, false, true, "time")),
                Field("size", "Size", null, true, Input.Number(null)),
                Field("team", "Team", null, false, Input.OneOf(TEAMS, null)),
            )
        show(ISSUE.copy(fields = fields))
        val required = SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Required")
        val optional = SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Optional")
        compose.onNode(hasContentDescription("Day") and hasText("Required")).assert(required)
        compose.onNode(hasContentDescription("Time") and hasText("Optional")).assert(optional)
        field("Size").assert(required).performTextReplacement("2")
        field("Size").assert(required)
        compose.onNode(hasContentDescription("Team") and hasText("Optional")).assert(optional)
    }

    @Test
    fun datesAndLocalTimesFollowThePhonesLanguage() {
        val time = "09:15:00" + OffsetTime.now().offset.id
        val fields =
            listOf(
                Field("day", "Day", null, true, Input.Text("2028-02-28", false, true, "date")),
                Field("at", "Time", null, true, Input.Text(time, false, true, "time")),
            )
        val form = ISSUE.copy(fields = fields)
        val draft = FormDraft(form)
        val menu = AboveMenu()
        for ((locale, day) in listOf(Locale.US to "Feb 28, 2028", Locale.FRANCE to "28 févr. 2028")) {
            val config = Configuration(compose.activity.resources.configuration).apply { setLocale(locale) }
            val context = compose.activity.createConfigurationContext(config)
            stage.show(menu = menu) {
                CompositionLocalProvider(LocalConfiguration provides config, LocalContext provides context) {
                    FormCard(WaitingAsk(form, delivery, NOW), 1, draft, { answers += it }, {}, menu)
                }
            }
            stage.screenshot("session-050-${locale.language}")
            val clock = if (DateFormat.is24HourFormat(context)) "09:15" else "9:15 AM"
            compose.onNodeWithText(day).assertIsDisplayed()
            compose.onNodeWithContentDescription("Day, $day").assertIsDisplayed()
            compose.onNodeWithText(clock).assertIsDisplayed()
            compose.onNodeWithContentDescription("Time, $clock").assertIsDisplayed()
        }
        send("day" to Words("2028-02-28"), "at" to Words(time))
    }

    @Test
    fun unreadableValuesStayAsTheyCame() {
        val fields =
            listOf(
                Field("day", "Day", null, true, Input.Text("2027-02-29", false, true, "date")),
                Field("at", "Time", null, true, Input.Text("09:15:99Z", false, true, "time")),
            )
        show(ISSUE.copy(fields = fields))
        compose.onNodeWithText("2027-02-29").assertIsDisplayed()
        compose.onNodeWithText("09:15:99Z").assertIsDisplayed()
    }

    @Test
    fun aForm() {
        show(ISSUE)
        for (word in listOf("Linear needs a few details", "Phone apps", "Tell the team", "Decline")) {
            compose.onNodeWithText(word).assertIsDisplayed()
        }
        stage.screenshot("session-050")
        val list = compose.onNodeWithContentDescription("Team, Phone apps").captureToImage()
        with(compose.density) { list.assertInk(ZerosColors.fg3, left = list.width - 32.dp.roundToPx()) }
        send(
            "team" to Chosen(setOf("phone")),
            "tell" to Yes(true),
            "title" to Words("Working rows: match the easing"),
            "due" to Words(""),
        )
    }

    @Test
    fun aChoiceFromTheMenu() {
        show(ISSUE)
        compose.onNode(hasContentDescription("Team, Phone apps") and hasClickAction()).performClick()
        compose.waitForIdle()
        stage.screenshot("session-050-menu")
        compose.onNodeWithText("Leave empty").assertDoesNotExist()
        stage.press("Desktop, The Mac and Windows")
        compose.onNodeWithText("Desktop").assertIsDisplayed()
        compose.onNodeWithText("Tell the team").performClick().assertIsOff()
        field("Title").performTextReplacement("Another title")
        field("Due date").performTextReplacement("2026-12-31")
        send(
            "team" to Chosen(setOf("desktop")),
            "tell" to Yes(false),
            "title" to Words("Another title"),
            "due" to Words("2026-12-31"),
        )
    }

    @Test
    fun aNoAndTheCross() {
        show(ISSUE, count = 2)
        compose.onNodeWithText("1 of 2").assertIsDisplayed()
        stage.press("Decline")
        stage.icon("Skip the form").performClick()
        assertEquals(listOf(Answer.Decline, Answer.Dismiss), answers)
    }

    @Test
    fun whatIsMissingOrWrong() {
        val points = Field("points", "Points", "From 0 to 13", isRequired = true, Input.Number(null))
        val labels = Field("labels", "Labels", null, isRequired = true, Input.SomeOf(LABELS, emptySet(), false))
        val team = ISSUE.fields[0].copy(input = Input.OneOf(TEAMS, null))
        val title = ISSUE.fields[1].copy(input = Input.Text(null, takesEmpty = false, keepsBlanks = true))
        show(ISSUE.copy(message = "Fill in the issue", fields = listOf(team, title, points, labels)))
        compose.onNode(hasContentDescription("Team") and hasText("Required")).assertIsDisplayed()
        compose.onNodeWithText("This is needed").assertDoesNotExist()
        field("Points").performScrollTo().performTextReplacement("many")
        stage.press("Send")
        assertEquals(emptyList<Answer>(), answers)
        // The first one is in sight again.
        compose.onNode(hasContentDescription("Team") and hasText("Required")).assertIsDisplayed()
        stage.screenshot("session-050-missing")
        assertEquals(3, compose.onAllNodes(hasText("This is needed")).fetchSemanticsNodes().size)
        compose.onNodeWithText("Write a number, such as 12 or 3.5").performScrollTo().assertIsDisplayed()
        stage.screenshot("session-050-not-a-number")

        field("Points").performTextReplacement(" 5 ")
        compose.onNodeWithText("Write a number, such as 12 or 3.5").assertDoesNotExist()
        field("Title").performScrollTo().performTextReplacement("Rows")
        compose
            .onNodeWithText("Bug")
            .performScrollTo()
            .performClick()
            .assertIsOn()
        compose.onNode(hasContentDescription("Team") and hasText("Required")).performScrollTo().performClick()
        compose.waitForIdle()
        stage.press("Phone apps")
        send(
            "team" to Chosen(setOf("phone")),
            "labels" to Chosen(setOf("bug")),
            "title" to Words("Rows"),
            "points" to Words(" 5 "),
        )
    }

    @Test
    fun nothingMovesWhileItIsPutRight() {
        val text = Input.Text(null, takesEmpty = false, keepsBlanks = true)
        val first = Field("first", "First", null, isRequired = true, text)
        val between = List(8) { Field("$it", "Field $it", null, isRequired = false, text) }
        show(ISSUE.copy(fields = listOf(first) + between + first.copy(id = "last", label = "Last")))
        field("Last").performScrollTo()
        stage.press("Send")
        field("First").assertIsDisplayed().performTextInput("a")
        compose.waitForIdle()
        field("First").assertIsDisplayed()
        // The next try leads on to the next one.
        stage.press("Send")
        field("Last").assertIsDisplayed()
        field("First").assertIsNotDisplayed()
    }

    @Test
    fun whatNobodyTouched() {
        val fields =
            listOf(
                Field("sure", "Make it public", null, isRequired = true, Input.YesOrNo(null)),
                Field("tell", "Tell the team", null, isRequired = false, Input.YesOrNo(null)),
                Field("all", "Labels", null, isRequired = true, Input.SomeOf(LABELS, emptySet(), takesNone = true)),
                Field("some", "Areas", null, isRequired = false, Input.SomeOf(TEAMS, emptySet(), takesNone = true)),
                Field("team", "Team", null, isRequired = false, Input.OneOf(TEAMS, "phone")),
                Field("new", "Something new", null, isRequired = false, Input.Unknown),
            )
        val ask = ISSUE.copy(server = null, fields = fields)
        show(ask)
        compose.onNodeWithText("A tool needs a few details").assertIsDisplayed()
        compose.onNodeWithText("This can’t be filled in here").performScrollTo().assertIsDisplayed()
        stage.screenshot("session-050-kinds")
        // A switch that is off says no. One that isn't needed says nothing until somebody touches it.
        send("sure" to Yes(false), "all" to Chosen(emptySet()), "team" to Chosen(setOf("phone")))

        show(ask)
        val required = SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Required")
        val optional = SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Optional")
        compose.onNodeWithText("Make it public").assert(required).assertIsOff()
        compose
            .onNodeWithText("Tell the team, optional")
            .performScrollTo()
            .assert(optional)
            .performClick()
            .assertIsOn()
            .assert(optional)
            .performClick()
            .assertIsOff()
        compose.onNodeWithText("Bug").assert(required).assertIsOff()
        compose.onNodeWithText("Areas, optional").performScrollTo().assertIsDisplayed()
        val area = compose.onNode(hasText("Desktop") and hasClickAction())
        area
            .performScrollTo()
            .assert(optional)
            .performClick()
            .assertIsOn()
            .assert(optional)
            .performClick()
            .assertIsOff()
        compose.onNode(hasContentDescription("Team, Phone apps")).performScrollTo().performClick()
        compose.waitForIdle()
        stage.press("Leave empty")
        // Clearing an optional list omits the field. The required list still sends an explicit empty array.
        send("sure" to Yes(false), "tell" to Yes(false), "all" to Chosen(emptySet()))
    }

    @Test
    fun onItsWayAndNotArrived() {
        val draft = FormDraft(ISSUE)
        show(ISSUE, draft)
        stage.press("Send")
        val answer = answers.single()
        delivery = Delivery.Answering(answer)
        compose.waitForIdle()
        stage.screenshot("session-063-form")
        stage.press("Decline")
        stage.press("Tell the team")
        assertEquals(listOf(answer), answers)
        for (word in listOf("Decline", "Send", "Tell the team")) compose.onNodeWithText(word).assertIsNotEnabled()
        compose.onNodeWithContentDescription("Team, Phone apps").assertIsNotEnabled()
        delivery = Delivery.NotDelivered(answer)
        compose.waitForIdle()
        compose.onNodeWithText("Your answer didn’t arrive.").assertIsDisplayed()
        stage.screenshot("session-064-form")
        stage.press("Try again")
        assertEquals(1, retries)
        stage.press("Tell the team")
        stage.press("Send")
        assertEquals(2, answers.size)
        assertEquals(1, retries)
    }

    @Test
    fun aHugeWordIsBroken() {
        val text = Input.Text(null, takesEmpty = false, keepsBlanks = true)
        show(ISSUE.copy(message = HUGE_WORD, fields = listOf(Field("a", "Title", HUGE_WORD, isRequired = true, text))))
        field("Title").performTextInput(HUGE_WORD)
        compose.assertHugeWordIsBroken()
        send("a" to Words(HUGE_WORD))
    }

    @Test
    fun aChangedToolCannotInheritTheFormDraft() {
        val drafts = AskDrafts()
        val form = ISSUE.copy(fields = ISSUE.fields.map { it.copy(isSecret = it.id == "title") })
        val first = drafts.of(form)
        assertSame(first, drafts.of(form.copy(stopsAt = NOW)))
        assertNotSame(first, drafts.of(form.copy(host = "elsewhere.example")))
        assertNotSame(drafts.of(form), drafts.of(form.copy(message = "Describe another issue")))
        assertNotSame(drafts.of(form), drafts.of(form.copy(server = "Reports")))
    }

    @Test
    fun theDraftStaysAsLongAsTheForm() {
        val drafts = AskDrafts()
        val draft = drafts.of(ISSUE)
        show(ISSUE, draft)
        field("Title").performTextReplacement("hunter2")
        assertFalse("a tool can ask for a password", "hunter2" in draft.toString())
        show(ISSUE, drafts.of(ISSUE.copy(stopsAt = NOW)))
        compose.onNodeWithText("hunter2").assertIsDisplayed()
        assertSame(draft, drafts.of(ISSUE))
        assertNotSame(draft, drafts.of(ISSUE.copy(fields = ISSUE.fields.take(2))))
        drafts.keep(emptyList())
        assertNotSame(draft, drafts.of(ISSUE))
    }

    @Test
    fun largeType() {
        stage.fontScale = 2f
        show(ISSUE.copy(message = "Fill in the issue. ".repeat(6).trim()))
        stage.screenshot("session-050-large")
        for (word in listOf("Decline", "Send")) compose.onNodeWithText(word).assertIsDisplayed()
        compose
            .onNodeWithText("Tell the team")
            .performScrollTo()
            .assertIsDisplayed()
            .assertIsOn()
        stage.screenshot("session-050-large-end")
        assertTrue(answers.isEmpty())
    }

    private companion object {
        val NOW: Instant = Instant.parse("2026-12-26T09:41:00Z")
        val TEAMS =
            listOf(
                Form.Option("phone", "Phone apps", "phone apps"),
                Form.Option("desktop", "Desktop", "The Mac and Windows"),
            )
        val LABELS = listOf(Form.Option("bug", "Bug", null), Form.Option("ui", "Design", null))
        val ISSUE =
            Form(
                id = "form",
                chatId = "chat",
                agent = ServerValue.Known(AgentId.Claude),
                executionId = "run",
                server = "Linear",
                host = "linear.app",
                message = null,
                fields =
                    listOf(
                        Field("team", "Team", null, isRequired = true, Input.OneOf(TEAMS, "phone")),
                        Field(
                            "title",
                            "Title",
                            null,
                            isRequired = true,
                            Input.Text("Working rows: match the easing", takesEmpty = false, keepsBlanks = true),
                        ),
                        Field("due", "Due date", null, isRequired = false, Input.Text(null, false, true)),
                        Field("tell", "Tell the team", null, isRequired = true, Input.YesOrNo(true)),
                    ),
                stopsAt = null,
            )
    }
}
