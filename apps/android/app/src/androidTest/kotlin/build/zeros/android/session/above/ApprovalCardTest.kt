package build.zeros.android.session.above

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.WindowInfo
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.SessionSamples
import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Approval
import build.zeros.core.asks.Approval.Action
import build.zeros.core.asks.Approval.Choice
import build.zeros.core.asks.Approval.Kind
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.FileChange
import build.zeros.core.asks.FileChange.Line
import build.zeros.core.asks.Pick
import build.zeros.core.asks.Question
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.turns.Working
import build.zeros.session.above.AboveMenu
import build.zeros.session.above.ApprovalCard
import build.zeros.session.above.FoldedApproval
import build.zeros.session.above.OpenPageCard
import build.zeros.session.above.opensPage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant

/** Every approval as its drawing shows it, under the number it has there, and those that have no drawing. */
@RunWith(AndroidJUnit4::class)
class ApprovalCardTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val stage by lazy { AboveStage(compose, SessionSamples.merging) }
    private val answers = mutableListOf<Answer>()
    private val opened = mutableListOf<Action.Changes>()
    private var retries = 0

    @Before
    fun open() = stage.open()

    private fun show(
        approval: Approval,
        delivery: Delivery = Delivery.Waiting,
        count: Int = 1,
        isNew: Boolean = false,
        opensWide: Boolean = true,
        root: String? = null,
    ) {
        answers.clear()
        opened.clear()
        retries = 0
        val menu = AboveMenu()
        stage.show(isNew, menu) {
            ApprovalCard(
                waiting = WaitingAsk(approval, delivery, NOW),
                count = count,
                onAnswer = { answers += it },
                onRetry = { retries++ },
                menu = menu,
                onOpenChanges = if (opensWide) ({ opened += it }) else null,
                root = root,
            )
        }
    }

    private fun layout(text: SemanticsNodeInteraction): TextLayoutResult {
        val layouts = mutableListOf<TextLayoutResult>()
        val action = text.fetchSemanticsNode().config[SemanticsActions.GetTextLayoutResult].action
        assertEquals(true, action?.invoke(layouts))
        return layouts.single()
    }

    private fun assertShows(vararg words: String) {
        for (word in words) compose.onNodeWithText(word).assertIsDisplayed()
    }

    private fun assertAnswered(choice: Choice) = assertEquals(listOf<Answer>(Answer.Choose(choice)), answers)

    @Test
    fun runACommand() {
        show(merge)
        assertShows("Do you want to run this command?", "$ pnpm agent:merge 1598", "Merge pull request 1598 into main")
        stage.screenshot("session-052")
        stage.buttons().assertCountEquals(3)
        stage.press("Allow once")
        assertAnswered(ONCE)

        show(merge)
        stage.press("Deny")
        assertAnswered(DENY)
        show(merge.copy(choices = listOf(ONCE)))
        stage.buttons().assertCountEquals(2)
        stage.screenshot("session-052-once-only")
    }

    @Test
    fun aServerSessionPolicyKeepsItsOwnName() {
        val rule = choice("acceptForSession", "Approve for session", Kind.Always)
        show(merge.copy(choices = listOf(ONCE, rule)))
        stage.icon("More choices").performClick()
        assertShows("Approve for session")
        compose.onNodeWithText("Allow for this chat").assertDoesNotExist()
    }

    @Test
    fun moreWaysToAllow() {
        show(merge)
        stage.icon("More choices").performClick()
        assertShows("Allow for this chat", "Allow for this workspace: pnpm agent:merge *")
        stage.screenshot("session-053")

        stage.press("Allow for this workspace: pnpm agent:merge *")
        assertEquals("it is asked once more", emptyList<Answer>(), answers)
        val meaning = "The agent won’t ask about this again in this project. You can’t undo that on the phone."
        assertShows("Allow for this workspace: pnpm agent:merge *?", "$ pnpm agent:merge 1598", meaning)
        stage.screenshot("session-053-sure")
        stage.press("Allow")
        assertEquals("the button just came under the finger", emptyList<Answer>(), answers)
        stage.letStand()
        stage.press("Back")
        assertShows("Do you want to run this command?")

        stage.letStand()
        stage.icon("More choices").performClick()
        stage.press("Allow for this chat")
        assertShows("Allow for this chat?")
        stage.letStand()
        stage.press("Allow")
        assertAnswered(SESSION)
    }

    @Test
    fun theServersOwnWordsForAChoice() {
        val ruleName = "Approve and remember command rule: pnpm agent:merge"
        val rule = choice("acceptWithExecpolicyAmendment:1", ruleName, Kind.Always)
        val block = choice("applyNetworkPolicyAmendment:2", "Deny and block example.com", Kind.DenyAlways)
        val new = Choice("later", "Ask me tomorrow", ServerValue.Unknown("allow_later"), lasts = false)
        val cancel = choice("cancel", "Cancel", Kind.DenyAlways, lasts = false)
        val claudes = choice("allow_always", "Allow for this chat", Kind.Always, lasts = false)
        show(merge.copy(choices = listOf(ONCE, rule, block, new, cancel, claudes)))
        stage.icon("More choices").performClick()
        assertShows(ruleName, "Deny and block example.com", "Ask me tomorrow")
        for (word in listOf("Cancel", "Allow for this chat")) compose.onNodeWithText(word).assertDoesNotExist()
        stage.screenshot("approval-own-words")
        stage.press(ruleName)
        assertShows(
            "Every command that begins the same way then runs without asking. You can’t undo that on the phone.",
        )
        stage.letStand()
        stage.press("Back")
        stage.letStand()
        stage.icon("More choices").performClick()
        stage.press("Deny and block example.com")
        assertShows("Deny and block example.com?", "This also counts the next time. You can’t undo that on the phone.")
        stage.letStand()
        stage.press("Deny")
        assertAnswered(block)

        show(merge.copy(choices = listOf(new)))
        stage.press("Ask me tomorrow")
        stage.letStand()
        stage.press("Yes")
        assertAnswered(new)
        show(merge.copy(choices = listOf(PROJECT, SESSION)))
        stage.press("Allow for this workspace: pnpm agent:merge *")
        assertEquals("a lasting one is never the first tap", emptyList<Answer>(), answers)
        show(merge.copy(choices = emptyList()))
        stage.buttons().assertCountEquals(1)
        stage.press("Deny")
        assertAnswered(DENY)
    }

    @Test
    fun applyAChange() {
        show(approval(Action.Changes(listOf(LEAD), null, null)))
        assertShows("Do you want to apply this change?", "ActivityLead.swift", "+2 −1")
        compose.onNodeWithText("style: waiting ? .stream", substring = true).assertIsDisplayed()
        stage.screenshot("session-054")
        stage.icon("Open wide").performClick()
        assertEquals(listOf(Action.Changes(listOf(LEAD), null, null)), opened)
        compose.onNodeWithText("$IOS/Sources/Home").assertDoesNotExist()
        compose.onNodeWithText("ActivityLead.swift").performClick()
        assertShows("$IOS/Sources/Home")
        stage.press("Allow once")
        assertAnswered(ONCE)

        val all = PROJECT.copy(name = "Allow all edits in this workspace")
        show(approval(Action.Changes(listOf(LEAD), null, null), choices = listOf(ONCE, all)))
        stage.icon("More choices").performClick()
        stage.press("Allow all changes to files")
        assertShows("Allow all changes to files?")
        stage.screenshot("session-054-sure")
        stage.letStand()
        stage.press("Allow")
        assertAnswered(all)
    }

    @Test
    fun applySeveralChanges() {
        val files =
            listOf(
                LEAD,
                FileChange("$IOS/Sources/Home/Easing.swift", FileChange.Kind.Add, added("let easing = 1", "", "}")),
                FileChange("$IOS/Tests/OldEasingTests.swift", FileChange.Kind.Delete, lines = null),
            )
        val action = Action.Changes(files, "Match the easing of the desktop", null)
        show(approval(action))
        assertShows("Apply changes to 3 files?", "New · $IOS/Sources/Home", "Deleted · $IOS/Tests")
        assertShows("Match the easing of the desktop", "The agent didn’t send the lines.")
        stage.screenshot("session-054-several")
        compose.onNodeWithText("let easing = 1", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Easing.swift").performClick()
        compose.onNodeWithText("let easing = 1", substring = true).assertExists()
        compose.onNodeWithText("style: waiting", substring = true).assertDoesNotExist()
        stage.icon("Open wide").performClick()
        assertEquals(listOf(action), opened)
    }

    @Test
    fun oddChanges() {
        val whole = "/home/user/zeros/src/a.ts"
        val edit = listOf(Line(Line.Kind.Removed, "const a = 1"), Line(Line.Kind.Added, "\tconst a = 2"))
        val lines = edit + Line(Line.Kind.Gap, "") + Line(Line.Kind.Same, "end")
        val file = FileChange(whole, FileChange.Kind.Edit, lines, isPartly = true)
        show(approval(Action.Changes(listOf(file), null, "/work/shared")), root = "/home/user/zeros", opensWide = false)
        assertShows("a.ts", "It changes more than these lines.")
        assertShows("The agent may then write anywhere in /work/shared.")
        compose.onNodeWithContentDescription("Open wide").assertDoesNotExist()
        compose.onNodeWithText("+1", substring = true).assertDoesNotExist()
        compose.onNodeWithText("src").assertDoesNotExist()
        stage.screenshot("session-054-odd")

        // What lies outside the workspace says so at once.
        val hosts = FileChange("/etc/hosts", FileChange.Kind.Edit, null, movedFrom = "/etc/old")
        show(approval(Action.Changes(listOf(hosts), null, null)), root = "/home/user/zeros")
        assertShows("hosts", "Moved from /etc/old · /etc", "The agent didn’t send the lines.")
        show(approval(Action.Changes(emptyList(), null, null)))
        assertShows("Do you want to apply this change?", "The agent didn’t say which files.")
    }

    @Test
    fun aHugeChangeCanBeReadInFull() {
        val lines = added(*Array(4000) { "line $it" })
        show(approval(Action.Changes(listOf(FileChange("new.ts", FileChange.Kind.Write, lines)), null, null)))
        assertShows("+4000 −0", "Allow once")
        compose.onNodeWithText("line 3999", substring = true).assertDoesNotExist()
        compose.onNodeWithText("3,900 more lines", substring = true).assertDoesNotExist()
        compose.onNodeWithText("3900 more lines").performScrollTo().performClick()
        compose.onNodeWithText("line 3999", substring = true).assertExists()

        val long = added("x".repeat(300_000), "end")
        show(approval(Action.Changes(listOf(FileChange("min.js", FileChange.Kind.Write, long)), null, null)))
        compose.assertHugeWordIsBroken()
        assertShows("min.js", "Allow once")
        val drawn = layout(compose.onNodeWithText("xxx", substring = true))
        assertTrue("it begins behind its number", drawn.getLineEnd(0) > 20)
        stage.screenshot("session-054-long-line")
    }

    @Test
    fun aHugeWordIsBroken() {
        show(approval(Action.Command(HUGE_WORD, HUGE_WORD, null)))
        compose.assertHugeWordIsBroken()
        compose.onNode(hasText("a,b;a,b;", substring = true) and hasClickAction()).performClick()
        assertShows("Do you want to run this command?", "Allow once")
        show(approval(LINEAR.copy(values = listOf(Approval.Value("text", HUGE_WORD)))))
        compose.assertHugeWordIsBroken()
        assertShows("Text", "Allow once")
        show(approval(Action.OutsideWrite("/$HUGE_WORD", null, null, HUGE_WORD)))
        compose.assertHugeWordIsBroken()
        assertShows("Allow once")
    }

    @Test
    fun useAConnectedTool() {
        show(approval(LINEAR))
        assertShows("Linear wants to use “Create issue”", "Can make changes · as Phone apps", "Title", "Phone apps")
        stage.screenshot("session-055")
        stage.press("Allow once")
        assertAnswered(ONCE)

        val claudes =
            LINEAR.copy(
                server = "linear_0123456789abcdef0123456789abcdef",
                name = "get_GitHub_PR",
                account = null,
            )
        show(approval(claudes.copy(canMakeChanges = false)))
        assertShows("Linear wants to use “Get GitHub PR”", "Read only")
        val always = choice("allow_always", "Always allow", Kind.Always)
        val codex = Action.Tool("linear", null, null, null, null, emptyList(), "Tool: create_issue")
        show(approval(codex, "Allow linear to run this tool?", listOf(ONCE, always)))
        assertShows("Allow linear to run this tool?", "Tool: create_issue")
        stage.icon("More choices").performClick()
        stage.press("Always allow")
        assertShows("Always allow?")
    }

    @Test
    fun writeOutsideTheWorkspace() {
        val action = Action.OutsideWrite("/home/user/reports", null, null, null)
        show(approval(action))
        assertShows("Do you want to allow write access outside the workspace?", "/home/user/reports")
        assertShows("Everything else outside the workspace stays closed.")
        stage.screenshot("session-057")

        show(approval(action.copy(command = "cp a /reports/a", reason = "Save it"), choices = listOf(ONCE)))
        assertShows("/home/user/reports", "$ cp a /reports/a", "Save it")
        stage.screenshot("session-057-command")
    }

    @Test
    fun accessToAnAddressAndOtherThings() {
        val network = Action.Network("example.com", "https", "curl https://example.com", "Read the page", null)
        show(approval(network))
        assertShows("Do you want to allow access to example.com?", "$ curl https://example.com", "Read the page")
        stage.screenshot("approval-network")
        show(approval(network.copy(protocol = "http")))
        assertShows("http://example.com")

        val other = Action.Other("WebFetch", "All of the page", "To compare", listOf(Approval.Value("maxLength", "20")))
        show(approval(other).copy(extras = listOf("Read · /etc")))
        assertShows("Do you want to allow this action?", "Web fetch", "All of the page", "To compare", "Read · /etc")
        assertShows("Max length", "20")
        stage.screenshot("approval-other")
        show(approval(Action.Other(null, null, null, emptyList())))
        assertShows("Do you want to allow this action?")
    }

    /** No is the safe answer then, so it is the white one, and nothing lasts. */
    @Test
    fun whatNeedsADeliberateAnswer() {
        val title = "Your organization requires your approval for this command"
        val once = ONCE.copy(name = "Approve once")
        val no = DENY.copy(name = "No")
        show(merge.copy(title = title, isExplicit = true, choices = listOf(once, PROJECT), deny = no))
        assertShows(title)
        stage.buttons().assertCountEquals(2)
        stage.screenshot("approval-explicit")
        stage.press("Approve once")
        assertAnswered(once)
        show(approval(LINEAR, "Auto mode couldn't check this").copy(isExplicit = true))
        assertShows("Linear wants to use “Create issue” · Can make changes · as Phone apps")
    }

    @Test
    fun openASignInPage() {
        val link = "https://linear.app/oauth/authorize"
        val answer = Answer.Picks(mapOf("url-action" to Pick(setOf("open"))))
        val pages = mutableListOf<String>()
        val page = page(link)
        val showPage = { question: Question, delivery: Delivery ->
            answers.clear()
            stage.show {
                val waiting = WaitingAsk(question, delivery, NOW)
                OpenPageCard(waiting, 1, { pages += it }, { answers += it }, { retries++ })
            }
        }
        showPage(page, Delivery.Waiting)
        assertShows("Linear needs you to sign in", "linear.app/oauth/authorize")
        assertShows("Sign in there, then come back. The agent goes on by itself.")
        stage.screenshot("session-056")
        stage.press("Open")
        assertEquals(listOf(link), pages)
        assertEquals(listOf<Answer>(answer), answers)
        showPage(page, Delivery.Waiting)
        stage.press("Not now")
        assertEquals(listOf<Answer>(Answer.Decline), answers)
        showPage(page, Delivery.NotDelivered(answer))
        stage.press("Try again")
        assertEquals(1, retries)
        assertEquals("the page is open already", 1, pages.size)

        for (other in listOf(
            "http://linear.app/a",
            "https://me@linear.app/a",
            "https://linear app",
            "intent:a",
            null,
        )) {
            assertFalse("$other", page(other).opensPage)
        }
    }

    @Test
    fun twoThingsWait() {
        show(merge, count = 2)
        assertShows("1 of 2")
        stage.screenshot("session-062")
    }

    @Test
    fun theAnswerIsOnItsWay() {
        show(merge, Delivery.Answering(Answer.Choose(ONCE)))
        stage.screenshot("session-063")
        stage.press("Allow once")
        stage.press("Deny")
        assertEquals(emptyList<Answer>(), answers)
        show(merge, Delivery.Answering(Answer.Choose(PROJECT)))
        assertShows("Allow for this workspace: pnpm agent:merge *?")
    }

    @Test
    fun theAnswerDidNotArrive() {
        show(merge, Delivery.NotDelivered(Answer.Choose(ONCE)))
        assertShows("Your answer didn’t arrive.", "Deny")
        compose.onNodeWithText("Allow once").assertDoesNotExist()
        stage.screenshot("session-064")
        stage.press("Try again")
        assertEquals(1, retries)
        stage.press("Deny")
        assertAnswered(DENY)

        // A no that didn't arrive can still become a yes.
        show(merge, Delivery.NotDelivered(Answer.Choose(DENY)))
        stage.screenshot("session-064-deny")
        stage.press("Try again")
        assertEquals(1, retries)
        stage.press("Allow once")
        assertAnswered(ONCE)

        show(merge, Delivery.NotDelivered(Answer.Choose(PROJECT)))
        assertShows("Allow for this workspace: pnpm agent:merge *?", "Your answer didn’t arrive.")
        stage.press("Try again")
        assertEquals(1, retries)
        assertEquals(emptyList<Answer>(), answers)
    }

    @Test
    fun anotherAnswerAfterANoThatDidNotArrive() {
        val delivery = mutableStateOf<Delivery>(Delivery.NotDelivered(Answer.Choose(DENY)))
        val menu = AboveMenu()
        stage.show(menu = menu) {
            ApprovalCard(WaitingAsk(merge, delivery.value, NOW), 1, { answers += it }, { retries++ }, menu, null)
        }
        val chooses = {
            stage.icon("More choices").performClick()
            stage.press("Allow for this workspace: pnpm agent:merge *")
            assertShows("Allow for this workspace: pnpm agent:merge *?")
            stage.letStand()
        }
        chooses()
        stage.press("Back")
        assertShows("Do you want to run this command?")
        stage.letStand()
        chooses()
        stage.press("Allow")
        assertAnswered(PROJECT)

        // Then that one doesn't arrive, and it is a no after all.
        compose.runOnIdle { delivery.value = Delivery.NotDelivered(Answer.Choose(PROJECT)) }
        compose.waitForIdle()
        stage.letStand()
        stage.press("Deny")
        assertEquals(Answer.Choose(DENY), answers.last())
        compose.runOnIdle { delivery.value = Delivery.Answering(Answer.Choose(DENY)) }
        assertShows("Do you want to run this command?")
        assertEquals(0, retries)
    }

    /** As on a phone on its side with large type, where buttons that stay would leave no room for what they allow. */
    @Test
    fun aLowWindow() {
        val low =
            object : WindowInfo {
                override val isWindowFocused = true
                override val containerDpSize = DpSize(892.dp, 412.dp)
            }
        val card = { scale: Float ->
            stage.fontScale = scale
            stage.show {
                CompositionLocalProvider(LocalWindowInfo provides low) {
                    ApprovalCard(WaitingAsk(merge, Delivery.Waiting, NOW), 1, { answers += it }, {}, AboveMenu(), null)
                }
            }
        }
        card(1f)
        assertShows("$ pnpm agent:merge 1598", "Allow once")
        stage.screenshot("approval-low")
        card(2f)
        assertShows("Do you want to run this command?", "$ pnpm agent:merge 1598")
        stage.screenshot("approval-low-large")
        compose.onNodeWithText("Allow once").performScrollTo()
        stage.press("Allow once")
        assertAnswered(ONCE)
    }

    @Test
    fun codeReadsFromTheLeftEverywhere() {
        val long = "git log --oneline --graph --decorate --all -- android ios packages scripts"
        stage.show {
            CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Rtl) {
                val asks = approval(Action.Command(long, null, null))
                ApprovalCard(WaitingAsk(asks, Delivery.Waiting, NOW), 1, {}, {}, AboveMenu(), null)
            }
        }
        assertEquals(LayoutDirection.Ltr, layout(compose.onNodeWithText("$ $long")).layoutInput.layoutDirection)
        stage.screenshot("approval-right-to-left")
    }

    @Test
    fun anApprovalWhileYouWrite() {
        var opens = 0
        val folded = { approval: Approval, delivery: Delivery ->
            stage.show(words = "and write the note for the release") {
                FoldedApproval(WaitingAsk(approval, delivery, NOW), { opens++ })
            }
        }
        folded(merge, Delivery.Waiting)
        assertShows("Do you want to run this command?", "$ pnpm agent:merge 1598")
        stage.screenshot("composer-084")
        stage.press("Answer")
        assertEquals(1, opens)
        folded(merge, Delivery.NotDelivered(Answer.Choose(ONCE)))
        assertShows("Your answer didn’t arrive.")
        folded(approval(Action.Changes(listOf(LEAD, LEAD.copy(path = "a/Easing.swift")), null, null)), Delivery.Waiting)
        assertShows("Apply changes to 2 files?", "ActivityLead.swift, Easing.swift")
        stage.screenshot("composer-084-changes")
        folded(approval(LINEAR), Delivery.Waiting)
        assertShows("Linear wants to use “Create issue”", "Can make changes · as Phone apps")
    }

    @Test
    fun aLongCommandUnfolds() {
        val long = "git -C /home/user/zeros log --oneline --graph --decorate --all -- apps/android apps/ios packages"
        show(approval(Action.Command(long, null, null)))
        stage.screenshot("session-052-long")
        val command = compose.onNodeWithText("$ $long")
        val folded = command.fetchSemanticsNode().size.height
        command.performClick()
        assertTrue(command.fetchSemanticsNode().size.height > folded)
        stage.screenshot("session-052-unfolded")
        assertEquals(emptyList<Answer>(), answers)

        show(approval(Action.Command(List(80) { "echo $it" }.joinToString("\n"), "All of them", null)))
        assertShows("Allow once")
        compose.onNodeWithText("All of them").performScrollTo().assertIsDisplayed()
        show(approval(Action.Command("echo " + "a".repeat(100_000), null, null)))
        assertShows("Allow once")
    }

    @Test
    fun oneTapIsOneAnswer() {
        var waiting by mutableStateOf(WaitingAsk(merge, Delivery.Waiting, NOW))
        val answer = { it: Answer ->
            answers += it
            waiting = waiting.copy(delivery = Delivery.Answering(it))
        }
        stage.show(isNew = true) { ApprovalCard(waiting, 1, answer, {}, AboveMenu(), null) }
        stage.press("Allow once")
        assertEquals("the card just came", emptyList<Answer>(), answers)
        stage.letStand()
        stage.press("Allow once")
        stage.press("Allow once")
        assertAnswered(ONCE)

        waiting = WaitingAsk(merge.copy(id = "next"), Delivery.Waiting, NOW.plusSeconds(1))
        stage.press("Allow once")
        assertAnswered(ONCE)
        stage.letStand()
        stage.press("Allow once")
        assertEquals(2, answers.size)
    }

    @Test
    fun largeType() {
        stage.fontScale = 2f
        show(merge)
        assertShows("Deny", "Allow once")
        stage.screenshot("session-052-large")
        stage.press("Allow once")
        assertAnswered(ONCE)
        show(approval(Action.Changes(listOf(LEAD), null, null)))
        assertShows("Allow once")
        stage.screenshot("session-054-large")
        show(approval(LINEAR))
        stage.screenshot("session-055-large")
        stage.show { FoldedApproval(WaitingAsk(merge, Delivery.Waiting, NOW), {}) }
        assertShows("Answer")
        stage.screenshot("composer-084-large")
    }

    /** A screen reader hears the card by its title, and an answer on its way as something that can't be pressed. */
    @Test
    fun whatAScreenReaderHears() {
        show(merge)
        val pane = SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, "Do you want to run this command?")
        compose.onNode(pane).assertExists()
        show(approval(Action.Changes(listOf(LEAD), null, null)))
        compose.onNodeWithContentDescription("Lines added: 2, removed: 1").assertExists()
        val lines = "Removed:   style: waiting ? .stream : .agent,"
        compose.onNodeWithContentDescription(lines, substring = true).assertExists()
        show(merge, Delivery.Answering(Answer.Choose(ONCE)))
        for (word in listOf("Allow once", "Deny")) {
            compose.onNode(hasText(word) and hasClickAction()).assertIsNotEnabled()
        }
        stage.icon("More choices").assertIsNotEnabled()
        show(merge)
        for (word in listOf("Allow once", "Deny")) compose.onNodeWithText(word).assertIsEnabled()
    }

    /** As high as the drawn field with two rows. */
    internal companion object {
        /** On its own, because the repository's tests take a whole path for a file that has to be there. */
        const val IOS = "apps/ios"

        val NOW: Instant = Instant.parse("2026-12-26T10:00:00Z")
        val CLAUDE = ServerValue.Known(AgentId.Claude)

        fun choice(
            id: String,
            name: String,
            kind: Kind,
            lasts: Boolean = true,
        ) = Choice(id, name, ServerValue.Known(kind), lasts)

        val ONCE = choice("allow_once", "Allow once", Kind.Once, lasts = false)
        val SESSION = choice("allow_always", "Allow for this chat", Kind.Always).copy(rememberedHere = true)
        val PROJECT = choice("allow_project", "Allow for this workspace: pnpm agent:merge *", Kind.Workspace)
        val DENY = choice("reject_once", "Deny", Kind.Deny, lasts = false)

        fun approval(
            action: Action,
            title: String? = null,
            choices: List<Choice> = listOf(ONCE, SESSION, PROJECT),
        ) = Approval("ask", "chat", CLAUDE, "run", title, action, emptyList(), choices, DENY, isExplicit = false)

        val merge = approval(Action.Command("pnpm agent:merge 1598", "Merge pull request 1598 into main", null))

        fun added(vararg lines: String) = lines.mapIndexed { index, line -> Line(Line.Kind.Added, line, index + 1) }

        val LEAD =
            FileChange(
                "$IOS/Sources/Home/ActivityLead.swift",
                FileChange.Kind.Edit,
                listOf(
                    Line(Line.Kind.Same, "  seed: seed, working: on,", 58),
                    Line(Line.Kind.Removed, "  style: waiting ? .stream : .agent,", 59),
                    Line(Line.Kind.Added, "  style: on ? .stream : .agent,", 59),
                    Line(Line.Kind.Added, "  easing: .desktop,", 60),
                ),
            )
        val LINEAR =
            Action.Tool(
                server = "Linear",
                name = "create_issue",
                canMakeChanges = true,
                account = "Phone apps",
                origin = "https://mcp.linear.app",
                values =
                    listOf(
                        Approval.Value("title", "Working rows: match the easing"),
                        Approval.Value("team", "Phone apps"),
                        Approval.Value(
                            "text",
                            "The rows use the old curve. The desktop has a softer one, see run-stream.tsx.",
                        ),
                    ),
                about = null,
            )

        fun page(link: String?): Question {
            val option = Question.Option("open", "Open linear.app", link, null, false, false, false, link)
            val prompt = "Linear is requesting access."
            val item =
                Question.Item(
                    "url-action",
                    prompt,
                    "Linear",
                    listOf(option),
                    takesSeveral = false,
                    takesWords = false,
                    isSecret = false,
                    suggestion = null,
                    takesEmptyWords = false,
                    keepsBlanks = false,
                )
            return Question("ask", "chat", CLAUDE, "run", listOf(item), true, null, null, canDecline = true)
        }
    }
}
