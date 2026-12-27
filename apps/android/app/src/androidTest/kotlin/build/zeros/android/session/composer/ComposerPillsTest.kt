package build.zeros.android.session.composer

import androidx.activity.ComponentActivity
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.composer.ComposerSamples.Companion.fileRow
import build.zeros.android.session.composer.ComposerSamples.Companion.lettered
import build.zeros.android.session.composer.ComposerSamples.Companion.words
import build.zeros.composer.SendLook
import build.zeros.core.composer.CommandAct
import build.zeros.core.composer.CommandTab
import build.zeros.core.composer.Lettered
import build.zeros.core.composer.Pill
import build.zeros.core.composer.Sign
import build.zeros.core.composer.SlashCommand
import build.zeros.core.composer.Suggestion
import build.zeros.core.composer.SuggestionList
import build.zeros.core.composer.SuggestionMenu
import build.zeros.core.composer.Typed
import build.zeros.core.composer.Words
import build.zeros.core.home.PullRequestState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Composer 52 to 63: the lists for @, / and #, and the pills in the words. */
@RunWith(AndroidJUnit4::class)
class ComposerPillsTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val screen by lazy { ComposerScreen(rule) }

    @Before
    fun show() = screen.show()

    private fun list(
        words: Words,
        sign: Sign,
        list: SuggestionList,
        tab: CommandTab? = null,
    ) {
        val at = words.text.lastIndexOf(sign.letter)
        val menu = SuggestionMenu(Typed(sign, words.text.substring(at + 1), at), list, tab)
        screen.write(words, screen.look.copy(send = SendLook.On, list = menu))
    }

    private fun rows(vararg rows: Suggestion) = SuggestionList.Rows(rows.asList())

    private fun folder(
        path: String,
        title: Lettered,
        detail: String,
        use: Suggestion.Folder.Use,
    ) = Suggestion.Folder(path, title, Lettered(detail), use)

    private fun command(
        name: String,
        about: String,
        kind: SlashCommand.Kind = SlashCommand.Kind.Command,
        typed: String = "",
        act: CommandAct? = null,
    ): Suggestion {
        val shown = if (kind == SlashCommand.Kind.Command) "/$name" else name
        return Suggestion.Command(SlashCommand(name, about, kind), lettered(shown, typed), Lettered(about), act)
    }

    @Test
    fun filesForAnAt() {
        list(
            Words("use the same curve as in @run-"),
            Sign.At,
            rows(
                folder("docs/pictures/run-stream", lettered("run-stream/", "run-"), "docs/pictures", OPEN),
                fileRow("docs/run-order.md", "run-"),
                fileRow("desktop/loading/run-stream.css", "run-", "desktop/src/renderer/shared/ui/loading"),
                fileRow("desktop/loading/run-stream.tsx", "run-", "desktop/src/renderer/shared/ui/loading"),
            ),
        )
        screen.save(52)
        rule.onNodeWithText("run-stream.tsx", useUnmergedTree = true).performClick()
        assertEquals(listOf("pick run-stream.tsx"), screen.actions.done)
    }

    @Test
    fun aListWithoutRows() {
        val at = Words("use the same curve as in @")
        list(at, Sign.At, SuggestionList.Loading)
        screen.save(53)
        list(Words("${at.text}runstrem"), Sign.At, SuggestionList.NothingFound)
        rule.onNodeWithText("No matches").assertIsDisplayed()
        screen.save(54)
        list(Words("${at.text}run"), Sign.At, SuggestionList.Unreachable)
        rule.onNodeWithText("Couldn’t load files").assertIsDisplayed()
        screen.save(55)
        rule.onNodeWithText("Try again").performClick()
        list(Words("${at.text}run"), Sign.At, SuggestionList.Asleep)
        rule.onNodeWithText("The workspace is asleep").assertIsDisplayed()
        rule.onNodeWithText("Start").performClick()
        assertEquals(listOf("load the list", "start the workspace"), screen.actions.done)
        list(Words("/nothing"), Sign.Slash, SuggestionList.NothingFound, CommandTab.All)
        rule.onNodeWithText("No commands match").assertIsDisplayed()
    }

    @Test
    fun insideAFolder() {
        list(
            words("compare it with {} and @docs/", ComposerSamples.loading),
            Sign.At,
            rows(
                Suggestion.File("docs/run-order.md", Lettered("docs/run-order.md"), Lettered("")),
                Suggestion.File("docs/menu-rules.md", Lettered("docs/menu-rules.md"), Lettered("")),
                folder("docs/pictures", Lettered("docs/pictures/"), "", OPEN),
                folder("docs", Lettered("docs/"), "", Suggestion.Folder.Use.TakeWhole),
            ),
        )
        rule.onNodeWithText("The whole folder", useUnmergedTree = true).assertIsDisplayed()
        screen.save(56)
    }

    @Test
    fun commandsAndSkills() {
        list(
            Words("/"),
            Sign.Slash,
            rows(
                command("review", "Look at the change of this branch"),
                command("context", "What fills the model’s memory"),
                command("compact", "Make room in a long chat", act = CommandAct.Compact),
            ),
            CommandTab.Commands,
        )
        rule.onNodeWithText("Commands").assertIsSelected()
        screen.save(57)
        rule.onNodeWithText("Skills").performClick()
        assertEquals(listOf("show Skills"), screen.actions.done)
        list(
            Words("/zer"),
            Sign.Slash,
            rows(
                command("zeros-workspaces", "Local and Cloud workspaces", SlashCommand.Kind.Skill, "zer"),
                command("zeros-ui", "Zeros design system", SlashCommand.Kind.Skill, "zer"),
            ),
            CommandTab.Skills,
        )
        screen.save(58)
    }

    @Test
    fun pullRequests() {
        fun row(
            number: Int,
            title: String,
            state: PullRequestState,
        ) = Suggestion.PullRequest(
            Pill.PullRequest(number, title, ""),
            state,
            lettered("#$number", "#15"),
            Lettered(title),
        )
        list(
            Words("do it as in #15"),
            Sign.Hash,
            rows(
                row(1540, "Icons in the menu", PullRequestState.Merged),
                row(1571, "Bottom bar on tablets", PullRequestState.Merged),
                row(1598, "Loader for working rows", PullRequestState.Open),
            ),
        )
        screen.save(59)
    }

    @Test
    fun allPillsInOneMessage() {
        val all =
            words(
                "{} change {} and everything in {} as in {} , then run {}",
                Pill.Skill("zeros-ui", "zeros-ui", null),
                ComposerSamples.stream,
                ComposerSamples.loading,
                ComposerSamples.pull,
                Pill.Command("review"),
            ).let { it.copy(text = it.text.replace(" ,", ",")) }
        screen.write(
            all,
            screen.look.copy(send = SendLook.On, tiles = listOf(screen.samples.shot(), ComposerSamples.spec)),
        )
        Thread.sleep(PICTURES)
        screen.save(60)
    }

    @Test
    fun aPillIsOnePiece() {
        val words = words("use the same curve as in {}", ComposerSamples.stream)
        screen.write(words.copy(text = words.text.trimEnd()), screen.look.copy(send = SendLook.On))
        val pill = words.text.trimEnd().lastIndex
        rule.runOnUiThread {
            screen.state.words.show(
                screen.state.words.edited
                    .copy(start = pill, end = pill + 1),
            )
        }
        screen.save(61)
    }

    @Test
    fun holdingAPillOpensItsMenu() {
        screen.write(
            words("change {} and match the timing", ComposerSamples.stream),
            screen.look.copy(send = SendLook.On),
        )
        rule.onNode(hasSetTextAction()).performTouchInput { longClick(percentOffset(.35f, .5f), HOLD) }
        rule.waitForIdle()
        rule.onNodeWithText("Copy path").assertIsDisplayed()
        screen.save(62)
        rule.onNodeWithText("Open").performClick()
        rule.waitForIdle()
        assertEquals(listOf("open ${ComposerSamples.stream}"), screen.actions.done)
    }

    @Test
    fun aPillInALineFromRightToLeft() {
        screen.isFromRight = true
        screen.write(words("\u05E9\u05E0\u05D4 {}", ComposerSamples.stream), screen.look.copy(send = SendLook.On))
        screen.save("pill-from-right-to-left")
        rule.onNode(hasSetTextAction()).performTouchInput { longClick(centerRight - Offset(90.dp.toPx(), 0f), HOLD) }
        rule.waitForIdle()
        rule.onNodeWithText("Copy path").assertIsDisplayed()
    }

    @Test
    fun aLongNameIsCutInTheMiddle() {
        screen.write(
            words(
                "why does {} fail since {}",
                Pill.File("ios/AppTests/ActivityLeadSnapshotsOnBothPhonesTests.swift"),
                ComposerSamples.pull,
            ),
            screen.look.copy(send = SendLook.On),
        )
        screen.save(63)
    }

    /** Android needs memory with the square of the length of a word: for a long one the app would end. */
    @Test
    fun aWordWithoutAnEndStandsInPieces() {
        val word = "q".repeat(3_000)
        screen.write(words("$word {} yes", ComposerSamples.stream), screen.look.copy(send = SendLook.On))
        val layouts = mutableListOf<TextLayoutResult>()
        val field = rule.onNode(hasSetTextAction())
        field.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { check(it(layouts)) }
        val shown =
            layouts
                .single()
                .layoutInput.text.text
        assertTrue(shown.split(' ', '\u200A').all { it.length <= 1_001 })
        assertEquals("$word yes", shown.filter { it == 'q' } + shown.takeLast(4))
        // The words themselves and the way to the pill stay as they are.
        assertEquals(
            word,
            screen.state.words.words.text
                .substringBefore(' '),
        )
        field.performTouchInput { longClick(bottomLeft + Offset(180.dp.toPx(), -PILL.toPx()), HOLD) }
        rule.waitForIdle()
        screen.save("long-word")
        rule.onNodeWithText("Copy path").assertIsDisplayed()
    }

    private companion object {
        val PILL = 12.dp
        val OPEN = Suggestion.Folder.Use.Open
        const val PICTURES = 150L
        const val HOLD = 1_000L
    }
}
