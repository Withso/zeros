package build.zeros.android.session.chat

import androidx.activity.ComponentActivity
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LocalRippleConfiguration
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.text.TextLayoutResult
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.OnPhone
import build.zeros.android.Screenshots
import build.zeros.android.session.SessionSamples
import build.zeros.android.useAppWindow
import build.zeros.composer.StopLook
import build.zeros.core.turns.Activity
import build.zeros.core.turns.Asked
import build.zeros.core.turns.Background
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.ChatPage
import build.zeros.core.turns.Group
import build.zeros.core.turns.Helpers
import build.zeros.core.turns.Said
import build.zeros.core.turns.Working
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosTheme
import build.zeros.design.ZerosType
import build.zeros.session.SessionFrame
import build.zeros.session.SessionMark
import build.zeros.session.chat.ChatBackground
import build.zeros.session.chat.ChatContentState
import build.zeros.session.chat.ChatMessages
import build.zeros.session.chat.ChatRequests
import build.zeros.session.chat.ChatScreens
import build.zeros.session.chat.ChatSources
import build.zeros.session.chat.FileState
import build.zeros.session.chat.ShownChat
import build.zeros.session.chat.TaskOutput
import build.zeros.session.chat.rememberOpenedChat
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * What a person can open in a chat, each opened in the way that a person does it, over the whole screen of a session.
 * The pictures have the numbers of the drawings.
 */
@RunWith(AndroidJUnit4::class)
class OpenedFramesTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private var state: ChatContentState by mutableStateOf(ChatContentState.Loading)
    private val workspace = FakeWorkspace()

    @OptIn(ExperimentalMaterial3Api::class)
    @Before
    fun show() {
        compose.useAppWindow()
        compose.setContent {
            ZerosTheme {
                // What a tap leaves behind goes by the phone's own clock, which no test can wait for.
                CompositionLocalProvider(LocalRippleConfiguration provides null) { OnPhone { Screen() } }
            }
        }
    }

    @Composable
    private fun Screen() {
        val opened = rememberOpenedChat("chat", workspace, NoRequests, clock = { workspace.time })
        opened.state = state
        val isWorking =
            (state as? ChatContentState.Messages)
                ?.chat
                ?.page
                ?.items
                ?.lastOrNull() is Working
        ChatScreens(opened, "Working rows", asleepLine = "zeros · Asleep", asleep = {}) {
            SessionFrame(
                title = SessionSamples.title.copy(mark = if (isWorking) SessionMark.Working else null),
                onBack = {},
                onSessions = {},
                onMore = {},
                isCovered = false,
                above = { ChatBackground(opened) },
                field = { SessionSamples.Field(StopLook.Ready.takeIf { isWorking }) },
            ) { padding -> ChatMessages(opened, padding) }
        }
    }

    private fun chat(
        vararg items: ChatItem,
        background: Background = Background(),
        working: Group? = null,
    ) {
        state = ChatContentState.Messages(ShownChat(ChatPage(items.toList(), null, background, listOfNotNull(working))))
    }

    /** An answer to [asked], and the end of its turn. */
    private fun turn(
        asked: Asked,
        vararg before: ChatItem,
        answer: Said,
    ) = chat(asked, *before, answer, ChatSamples.end(answer))

    private fun text(
        words: String,
        substring: Boolean = false,
    ) = compose.onNodeWithText(words, substring)

    private fun button(label: String) = compose.onNodeWithContentDescription(label)

    private fun waitFor(words: String) =
        compose.waitUntil(TIMEOUT) { compose.onAllNodesWithText(words).fetchSemanticsNodes().isNotEmpty() }

    private fun top(words: String) = text(words, substring = true).fetchSemanticsNode().positionInRoot.y

    /** Takes a picture as soon as everything is at rest, and looks for its most important words. */
    private fun save(
        name: String,
        vararg words: String,
    ) {
        compose.waitForIdle()
        Screenshots.save(compose.onRoot().captureToImage().asAndroidBitmap(), "session-$name")
        for (word in words) text(word).assertIsDisplayed()
    }

    @Test
    fun wordsWithHeadingsListsAndLinks() {
        turn(ChatSamples.asked("summarise the plan for the session screens"), answer = OpenedSamples.PLAN)
        save("015", "Session on both phones", "What comes first", "State", "Agree on one list")
        text("the list of cases", substring = true).assertIsDisplayed()
        text("Draw every frame, start with Session-01").assertIsDisplayed()
    }

    @Test
    fun codeAndATable() {
        val asked = ChatSamples.asked("how do I use it, and how is the last CI run?")
        turn(asked, answer = OpenedSamples.checked(OpenedSamples.FEW_CHECKS))
        save("016", "swift", "Table", "Give it a seed and a style:", "Only the upload to TestFlight waits.")
        turn(asked, answer = OpenedSamples.checked(OpenedSamples.SMALL))
        save("016-small", "swift", "Table", "Runner")
        turn(asked, answer = OpenedSamples.checked(OpenedSamples.CHECKS))
        compose.onAllNodesWithContentDescription("Open wide").onLast().performClick()
        save("017", "Table", "Emulator 17", "Started")
        text("From the answer of", substring = true).assertIsDisplayed()
        button("Copy the table").assertIsDisplayed()
        button("Close").performClick()
        compose.waitForIdle()
        text("Only the upload to TestFlight waits.").assertIsDisplayed()
    }

    @Test
    fun aPictureInAnAnswer() {
        turn(
            ChatSamples.asked("show me how the start time changed over the last builds"),
            ChatSamples.group(Activity.Ran to 1, Activity.Explored to 2),
            answer = OpenedSamples.CHARTED,
        )
        workspace.waitForPictures(1)
        save("018-picture", "Ran 1 command, read 2 files")
        button("Start time over ten builds, falling from 1.9 to 0.8 seconds").assertIsDisplayed()
    }

    @Test
    fun aPhoto() {
        chat(OpenedSamples.WITH_FILES)
        button("first.png").performClick()
        workspace.waitForPictures(3)
        save("021", "1 of 2")
        button("first.png").assertIsDisplayed()
        button("Close").assertIsDisplayed()
    }

    @Test
    fun aFile() {
        chat(OpenedSamples.WITH_FILES)
        text("menu-rules.md").performClick()
        save("022-loading", "menu-rules.md", "docs")
        workspace.file.value = FileState.Words(OpenedSamples.RULES, 4_096)
        waitFor("docs · 4 KB")
        save("022", "menu-rules.md", "docs · 4 KB")
        // Far down in a file a line still stands where its number says.
        val lines = with(compose.density) { ZerosType.code.lineHeight.toPx() * SMALL_TEXT * 15 }
        val below = top("Ground   #212121") - top("# Rules for menus")
        assertEquals(lines, below, 1f)
        button("Copy").assertIsDisplayed()
        button("Share").assertIsDisplayed()
        workspace.file.value = FileState.Unreadable
        waitFor("Couldn’t read this file")
        save("022-unreadable", "menu-rules.md", "Couldn’t read this file")
        workspace.file.value = FileState.Asleep
        text("zeros · Asleep").assertIsDisplayed()
        workspace.file.value = FileState.TooLarge
        waitFor("This file is too large to show here")
        save("022-too-large", "menu-rules.md", "This file is too large to show here")
    }

    @Test
    fun selectedWords() {
        with(ChatSamples) { chat(*FINISHED.dropLast(1).toTypedArray()) }
        val words = compose.onNodeWithText("It is already in the app.", substring = true)
        words.performTouchInput { longClick() }
        text("Select text").performClick()
        compose.waitForIdle()
        val layout = words.selectWords("draws", "timing")
        save("026")
        val picture = words.captureToImage().toPixelMap()

        fun ground(word: String): Color {
            val letter = layout.getBoundingBox(layout.text.indexOf(word))
            return picture[letter.left.toInt() + 1, letter.top.toInt() + 2]
        }
        assertEquals(ZerosColors.bg1, ground("It is"))
        assertNotEquals(ZerosColors.bg1, ground("pattern"))
        assertEquals(ZerosColors.bg1, ground("as the Mac"))
    }

    @Test
    fun theDetailsOfAnAnswer() {
        val details = ChatSamples.DETAILS.copy(isCostEstimated = true)
        with(ChatSamples) { chat(*FINISHED.dropLast(1).toTypedArray(), end(A2, details)) }
        text("All 51 tests pass.", substring = true).performTouchInput { longClick() }
        text("Details").performClick()
        save("028", "Details", "Finished", "3m 20s", "48,210 tokens", "about $0.94")
    }

    @Test
    fun theStepsOfAGroup() {
        with(ChatSamples) { chat(RUNNING, EXPLORED_4, OpenedSamples.LEADING, OpenedSamples.EDITED, A2, end(A2)) }
        text("Edited 2 files, ran 1 command").performClick()
        save("032", "Thought about the easing", "Ran the iOS tests")
        text("Edited ActivityLead.swift").performClick()
        compose.waitForIdle()
        text("Edited PuzzleGlyph.swift").performClick()
        save("033", "Thought about the easing", "Ran the iOS tests")
        text("let curve = Curve(0.55, 0, 0.25, 1)", substring = true).assertIsDisplayed()
    }

    @Test
    fun aCommandThatRuns() {
        workspace.time = SheetSamples.NOW
        chat(
            ChatSamples.RUNNING,
            ChatSamples.group(Activity.Explored to 2),
            OpenedSamples.LEADING,
            OpenedSamples.RUNS,
            working = OpenedSamples.RUNNING,
        )
        text("Running the iOS tests").performClick()
        compose.waitForIdle()
        compose.onAllNodesWithText("Running the iOS tests").onLast().performClick()
        save("034", "Edited 2 files, running 1 command", "Command", "Output", "  running testCompactView…")
    }

    @Test
    fun aStepThatFailed() {
        val answer =
            ChatSamples.said("One line was not used any more, so the check failed. I took it out, and now it passes.")
        turn(
            ChatSamples.RUNNING,
            ChatSamples.EXPLORED_4,
            OpenedSamples.LEADING,
            OpenedSamples.FAILED,
            answer = answer,
        )
        text("Edited 1 file, ran 2 commands (1 failed)").performClick()
        compose.waitForIdle()
        text("Ran the lint check").performClick()
        save("035", "Command", "Error", "exit 1 after 9s", "Ran the lint check again")
    }

    @Test
    fun everyKindOfStep() {
        val answer = OpenedSamples.LEADING
        turn(ChatSamples.RUNNING, OpenedSamples.EVERY_KIND, answer = answer)
        text("looked at 1 picture", substring = true).performClick()
        save("036", "Thought about the easing", "Looked at a picture")
        button("Show more").performSemanticsAction(SemanticsActions.Expand)
        save("036-whole", "Thought about the easing", "Used the skill zeros-ui")
        compose.onAllNodes(hasScrollToIndexAction()).onLast().performScrollToIndex(SheetSamples.everyKind.lastIndex)
        save("036-end", "3 of 5", "Answered", "Allowed", "#412", "Waited 30 seconds")
    }

    @Test
    fun aHelperOnItsPage() {
        workspace.time = SheetSamples.NOW
        chat(
            ChatSamples.asked("check that Android has the same rows"),
            ChatSamples.group(Activity.Explored to 2),
            Helpers("helpers", listOf(OpenedSamples.HELPER)),
        )
        text("Check the Android rows").performClick()
        save("038", "Helper of Working rows", "Explored 9 files", "Reading HomeSizes.kt", "1m 04s")
    }

    @Test
    fun aTaskInTheBackground() {
        workspace.time = SheetSamples.NOW
        val answer =
            ChatSamples.said("The preview runs. It keeps running while we go on, and I’ll tell you if it stops.")
        chat(
            ChatSamples.asked("start the preview and keep it running"),
            ChatSamples.group(Activity.Ran to 1),
            answer,
            ChatSamples.end(answer),
            background = Background(tasks = listOf(OpenedSamples.PREVIEW)),
        )
        text("pnpm dev").performClick()
        save("042-loading", "pnpm dev", "Running · 4m 10s", "Stop this task")
        workspace.output.value = TaskOutput.Printed(OpenedSamples.PRINTED)
        waitFor("$ pnpm dev")
        save("042", "Running · 4m 10s", "$ pnpm dev", "11:02:08 hmr update src/loader.ts", "Stop this task")
        workspace.output.value = TaskOutput.Gone
        waitFor("The output is no longer available")
        save("042-gone", "Running · 4m 10s", "The output is no longer available")
    }

    @Test
    fun messagesInBetweenAreSteps() {
        with(ChatSamples) { chat(RUNNING, OpenedSamples.WITH_MESSAGES, A2, end(A2)) }
        text("Explored 2 files, edited 2 files, ran 1 command").performClick()
        save("152", "Searched “style: .agent”", "Edited ActivityLead.swift", "Ran the iOS tests")
        text("I’ll switch the rows and take the easing from the desktop source.").assertIsDisplayed()
    }

    /** A workspace whose files a test decides. */
    private inner class FakeWorkspace : ChatSources {
        var time = ChatSamples.NOW
        val file = MutableStateFlow<FileState>(FileState.Loading)
        val output = MutableStateFlow<TaskOutput>(TaskOutput.Loading)
        private var read by mutableStateOf(0)

        fun waitForPictures(count: Int) {
            compose.waitUntil(TIMEOUT) { read >= count }
        }

        override suspend fun loadOlder() = true

        override suspend fun refresh() = Unit

        override suspend fun bytes(address: String): ByteArray {
            read++
            return if (address == OpenedSamples.CHART) OpenedSamples.chart() else OpenedSamples.photo()
        }

        override fun file(path: String): Flow<FileState> = file

        override fun output(task: String): Flow<TaskOutput> = output

        override suspend fun stop(task: String) = Unit
    }

    private object NoRequests : ChatRequests {
        override fun change(asked: Asked) = Unit

        override fun quote(
            messageId: String,
            words: String,
        ) = Unit

        override fun branch(said: Said) = Unit

        override fun updateApp() = Unit

        override fun goHome() = Unit
    }

    private companion object {
        const val TIMEOUT = 10_000L

        /** Of [OnPhone]. */
        const val SMALL_TEXT = .888f
    }
}

/** Holds the word [first] and moves the finger to the end of the word [last]. */
internal fun SemanticsNodeInteraction.selectWords(
    first: String,
    last: String,
): TextLayoutResult {
    val results = mutableListOf<TextLayoutResult>()
    performSemanticsAction(SemanticsActions.GetTextLayoutResult) { check(it(results)) }
    val layout = results.single()
    val start = layout.getBoundingBox(layout.text.indexOf(first) + 1).center
    val end = layout.getBoundingBox(layout.text.indexOf(last) + last.lastIndex - 1).center
    performTouchInput {
        down(start)
        advanceEventTime(viewConfiguration.longPressTimeoutMillis + 1)
        moveTo((start + end) / 2f, delayMillis = 0)
        moveTo(end, delayMillis = 0)
        up()
    }
    return layout
}

private val TextLayoutResult.text: String get() = layoutInput.text.text
