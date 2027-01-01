package build.zeros.android.session.chat

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import android.util.Base64
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.FontScale
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertWidthIsEqualTo
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.OnPhone
import build.zeros.android.Screenshots
import build.zeros.android.home.FakeHome
import build.zeros.android.home.HomeSamples
import build.zeros.android.session.SessionSamples
import build.zeros.android.session.above.ApprovalCardTest
import build.zeros.android.session.chat.ChatSamples.asked
import build.zeros.android.session.chat.ChatSamples.end
import build.zeros.android.session.chat.ChatSamples.group
import build.zeros.android.session.chat.ChatSamples.messages
import build.zeros.android.session.chat.ChatSamples.said
import build.zeros.android.session.chat.ChatSamples.step
import build.zeros.android.session.chat.ChatSamples.turning
import build.zeros.android.session.chat.ChatSamples.working
import build.zeros.android.swipeBack
import build.zeros.android.useAppWindow
import build.zeros.composer.ComposerHint
import build.zeros.composer.StopLook
import build.zeros.core.asks.Answered
import build.zeros.core.asks.Approval
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.turns.Activity
import build.zeros.core.turns.Attachment
import build.zeros.core.turns.Author
import build.zeros.core.turns.Background
import build.zeros.core.turns.BackgroundTask
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.ChatPage
import build.zeros.core.turns.Decided
import build.zeros.core.turns.Helper
import build.zeros.core.turns.Helpers
import build.zeros.core.turns.Now
import build.zeros.core.turns.Step
import build.zeros.core.turns.Turning
import build.zeros.core.turns.Working
import build.zeros.design.ZerosCard
import build.zeros.design.ZerosTheme
import build.zeros.design.ZerosType
import build.zeros.session.SessionFrame
import build.zeros.session.SessionMark
import build.zeros.session.SessionTitle
import build.zeros.session.above.AboveMenu
import build.zeros.session.above.ApprovalCard
import build.zeros.session.chat.ChatBackground
import build.zeros.session.chat.ChatContentState
import build.zeros.session.chat.ChatMessages
import build.zeros.session.chat.ChatScreens
import build.zeros.session.chat.ChatSources
import build.zeros.session.chat.ShownChat
import build.zeros.session.chat.noticeOf
import build.zeros.session.chat.rememberOpenedChat
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.time.Instant

/** Draws every frame of the design that shows the chat itself, on the whole screen of a session. */
@RunWith(AndroidJUnit4::class)
class ChatFramesTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val chat = FakeChat()
    private var state by mutableStateOf<ChatContentState>(ChatContentState.Loading)
    private var title by mutableStateOf(SessionSamples.title)
    private var hasOthers by mutableStateOf(true)
    private var olderReads = 0
    private var card by mutableStateOf<(@Composable () -> Unit)?>(null)
    private var keyboard by mutableStateOf(0.dp)

    private var canWrite by mutableStateOf(true)

    /** What the person writes. */
    private var words by mutableStateOf<String?>(null)

    /** Never has the messages before these. */
    private val sources =
        object : ChatSources by EmptyWorkspace {
            override suspend fun loadOlder(): Boolean {
                olderReads++
                return false
            }
        }

    @Composable
    private fun Session() {
        val opened = rememberOpenedChat("chat", sources, requests = chat, clock = { ChatSamples.NOW })
        opened.state = state
        ChatScreens(opened, "Working rows", asleep = {}) {
            SessionFrame(
                title = title,
                onBack = {},
                onSessions = if (hasOthers) ({}) else null,
                onMore = if (canWrite) ({}) else null,
                isCovered = false,
                notice = noticeOf(opened),
                above = {
                    ChatBackground(opened, Modifier.padding(bottom = 6.dp))
                    card?.invoke()
                },
                field = if (canWrite) ({ Field() }) else null,
            ) { padding -> ChatMessages(opened, padding) }
        }
    }

    @Composable
    private fun Field() {
        val isAgain = (state as? ChatContentState.Messages)?.changing != null
        SessionSamples.Field(
            stop = StopLook.Ready.takeIf { title.mark == SessionMark.Working || card != null },
            words = words,
            isChanging = isAgain,
            isSentAgain = isAgain,
            hint = if (state == ChatContentState.Empty) ComposerHint.NewChat else ComposerHint.FollowUp,
        )
    }

    private fun show(
        state: ChatContentState,
        largeText: Float? = null,
    ) {
        this.state = state
        compose.useAppWindow()
        compose.setContent {
            ZerosTheme {
                OnPhone(keyboard) {
                    if (largeText == null) {
                        Session()
                    } else {
                        val large = DeviceConfigurationOverride.FontScale(largeText)
                        DeviceConfigurationOverride(large) { Session() }
                    }
                }
            }
        }
    }

    private fun show(vararg items: ChatItem) = show(messages(*items))

    private fun showWorking(vararg items: ChatItem) {
        title = title.copy(mark = SessionMark.Working)
        show(*items)
    }

    /** The first root is the screen. The handles of a selection have roots of their own. */
    private val screen: SemanticsNodeInteraction get() = compose.onAllNodes(isRoot()).onFirst()

    /** The picture of a frame, in which all of these [words] can be read. */
    private fun save(
        number: String,
        vararg words: String,
    ) {
        compose.waitForIdle()
        Screenshots.save(screen.captureToImage().asAndroidBitmap(), "session-$number")
        for (word in words) compose.onNodeWithText(word, substring = true).assertIsDisplayed()
    }

    private fun hold(
        x: Dp,
        y: Dp,
    ) {
        screen.performTouchInput { longClick(Offset(x.toPx(), y.toPx())) }
        compose.waitForIdle()
    }

    @Test
    fun aFinishedTurn() {
        val finished = ChatSamples.FINISHED.toTypedArray()
        show(*finished)
        save("001", "how does the run stream loader work", "Explored 4 files", "All 51 tests pass.")
        state = messages(*finished, startedAt = ChatSamples.STARTED)
        save("008", "Started ", "4:12")
    }

    @Test
    fun theFirstTime() {
        show(ChatContentState.Loading)
        compose.mainClock.advanceTimeBy(1_000)
        save("002", "iOS native redesign", "Send follow up")
        compose.onNodeWithContentDescription("Loading the chat").assertIsDisplayed()
    }

    @Test
    fun theAppLooksForMore() {
        val finished = messages(*ChatSamples.FINISHED.toTypedArray())
        show(finished.copy(isGettingNews = true))
        save("003", "All 51 tests pass.")
        compose.onNodeWithContentDescription("Loading").assertIsDisplayed()
        state = finished.copy(hasOlder = true, isLoadingOlder = true)
        save("009", "All 51 tests pass.")
        compose.onNodeWithContentDescription("Loading earlier messages").assertIsDisplayed()
        state = finished
        compose.waitForIdle()
        state = finished.copy(hasOlder = true)
        save("010", "Couldn’t load more", "how does the run stream loader work")
        val reads = olderReads
        compose.onNodeWithText("Try again").performClick()
        compose.waitForIdle()
        assertEquals(reads + 1, olderReads)
        state = finished
        compose.onNodeWithText("Couldn’t load more").assertDoesNotExist()
    }

    @Test
    fun nothingToRead() {
        canWrite = false
        show(ChatContentState.Nothing(ChatContentState.Nothing.Why.NotLoaded))
        save("004", "Couldn’t load this chat", "Try again")
        state = ChatContentState.Nothing(ChatContentState.Nothing.Why.Offline)
        save("005", "You’re offline", "Try again")
        state = ChatContentState.Nothing(ChatContentState.Nothing.Why.Gone)
        title = SessionTitle("Chat", "zeros")
        hasOthers = false
        save("006", "This chat is no longer available", "Back to Home")
    }

    @Test
    fun aNewChat() {
        title = title.copy(place = "zeros · New chat")
        keyboard = KEYBOARD
        words = ""
        show(ChatContentState.Empty)
        save("007", "No messages yet")
    }

    @Test
    fun readingFurtherUp() {
        val below = said("\n".repeat(60))
        val items = arrayOf(asked("before"), *ChatSamples.LONG.toTypedArray(), below)
        show(*items)
        val list = compose.onNode(hasScrollToIndexAction())
        // The first line of the answer is at the upper edge, as in the drawing.
        list.performScrollToIndex(2)
        list.performSemanticsAction(SemanticsActions.ScrollBy) { scroll ->
            check(scroll(0f, 18 * compose.density.density))
        }
        save("011", "There are three places where a loader shows today:", "It fades in while you pull.")
        compose.onNodeWithContentDescription("Go to the newest message").assertIsDisplayed()
        title = title.copy(mark = SessionMark.Working)
        state = messages(*items, working(Now.Thinking, 8, "group"))
        save("012", "There are three places where a loader shows today:")
        compose.onNodeWithContentDescription("New activity").assertIsDisplayed()
    }

    @Test
    fun swipingBack() {
        state = messages(*ChatSamples.FINISHED.toTypedArray())
        val home = FakeHome()
        home.open(HomeSamples.ZEROS_TEAM, HomeSamples.state())
        home.workspace = { _, _ -> Session() }
        compose.useAppWindow()
        compose.setContent { OnPhone { home.Screens() } }
        compose.onNodeWithText("iOS native redesign").performClick()
        compose.swipeBack(1f)
        save("013", "All 51 tests pass.")
    }

    @Test
    fun theLargestLetters() {
        val approval =
            ApprovalCardTest.approval(
                Approval.Action.Command("pnpm test:ios", null, null),
                choices = listOf(ApprovalCardTest.ONCE),
            )
        val waiting = WaitingAsk(approval, Delivery.Waiting, Instant.EPOCH)
        card = { ApprovalCard(waiting, count = 1, onAnswer = {}, onRetry = {}, AboveMenu(), onOpenChanges = null) }
        show(
            messages(
                asked("use run stream for the working rows"),
                group(Activity.Edited to 2),
                said("Two of three test groups pass. The last one is still running."),
                working(Now.Doing(step(Step.Kind.Tool, title = "Running tests")), 134, "group"),
            ),
            largeText = 1.8f,
        )
        save("014", "use run stream", "Edited 2 files", "The last one is still running.", "Running tests")
        compose.onNodeWithText("Allow once").assertIsDisplayed()
    }

    @Test
    fun aLongMessage() {
        val listed = said("I wrote down 145 cases in eleven groups. The ones that wait for the server carry a mark.")
        val next =
            said(
                "Next I draw them in this order: reading, the agent works, the agent needs you, writing. Tell me if " +
                    "something else should come first.",
            )
        val counts = group(Activity.Explored to 38, Activity.Wrote to 1)
        show(ChatSamples.LONG_MESSAGE, counts, listed, next, end(next))
        save("019", "The list on Home feels good now.", "Show more", "Explored 38 files, wrote 1 file")
    }

    @Test
    fun photosAndAFile() {
        val got =
            said(
                "Got them. I take the row height and the check on the right from the second one, and leave the " +
                    "colours as ours.",
            )
        val attachments =
            listOf(
                photo("menus.png", 0xFF5D7F9C.toInt(), 0xFF2B3A4A.toInt()),
                photo("rows.png", 0xFF8B6FA8.toInt(), 0xFF3A2F45.toInt()),
                Attachment("menu-rules.md", "text/markdown", Attachment.Kind.Text, size = 4_096, path = "rules.md"),
            )
        val words = "here are two references. follow the second one for the menus, the rules are in the file"
        show(
            asked(words, attachments = attachments),
            group(Activity.SawPictures to 2, Activity.Explored to 1),
            got,
            end(got),
        )
        for (name in listOf("menus.png", "rows.png")) {
            val picture = compose.onNodeWithContentDescription(name).assertIsDisplayed()
            compose.waitUntil(LOADED) { picture.captureToImage().toPixelMap()[10, 60].luminance() > .1f }
        }
        save("020", "menu-rules.md", "4 KB", words, "Looked at 2 pictures, read 1 file")
    }

    /** A picture as in the drawings: plain shapes, no real one. */
    private fun photo(
        name: String,
        light: Int,
        dark: Int,
    ): Attachment {
        val width = 236f
        val height = 296f
        val bitmap = Bitmap.createBitmap(width.toInt(), height.toInt(), Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        paint.shader = LinearGradient(84f, 0f, 160f, .8f * height, light, dark, Shader.TileMode.CLAMP)
        canvas.drawPaint(paint)
        paint.shader = null

        fun shape(
            color: Int,
            left: Float,
            top: Float,
            right: Float,
            bottom: Float,
            corner: Float,
        ) {
            paint.color = color
            canvas.drawRoundRect(left * width, top * height, right * width, bottom * height, corner, corner, paint)
        }
        shape(0x8CFFFFFF.toInt(), .12f, .16f, .88f, .23f, 6f)
        shape(0x4DFFFFFF, .12f, .32f, .66f, .365f, 6f)
        shape(0x38000000, .12f, .44f, .8f, .86f, 12f)
        val file = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.PNG, 100, file)
        val address = "data:image/png;base64," + Base64.encodeToString(file.toByteArray(), Base64.NO_WRAP)
        return Attachment(name, "image/png", Attachment.Kind.Image, thumbnail = address)
    }

    @Test
    fun aTeammate() {
        val yes = said("Yes. The sign-in page uses the same loader, so nothing has to change there.")
        val changed = said("Changed. Only the working rows on Home use the run stream now.")
        show(
            asked("can you check the sign-in page as well?", author = Author("Maya")),
            group(Activity.Explored to 6),
            yes,
            end(yes),
            asked("good, then only the rows"),
            group(Activity.Edited to 1),
            changed,
            end(changed),
        )
        save("023", "Maya", "can you check the sign-in page as well?", "good, then only the rows")
    }

    @Test
    fun theMenuOfAnAnswer() {
        show(messages(*ChatSamples.WITHOUT_FOOTERS.toTypedArray()).copy(canBranch = true))
        hold(85.dp, 331.dp)
        save("024", "Copy", "Select text", "Share", "Side chat from here", "Details")
        assertNarrow("Menu of the answer")
    }

    /** No row of the menu named [title] has a check, so none keeps a place for one. */
    private fun assertNarrow(title: String) {
        compose
            .onNode(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, title))
            .assertWidthIsEqualTo(200.dp)
    }

    @Test
    fun theMenuOfAMessage() {
        show(messages(*ChatSamples.FINISHED.dropLast(1).toTypedArray()).copy(canChange = true))
        hold(300.dp, 431.dp)
        save("025", "Copy", "Select text", "Share", "Edit and send again")
        assertNarrow("Menu of the message")
    }

    @Test
    fun aMessageInTheFieldAgain() {
        keyboard = KEYBOARD
        words = ChatSamples.Q2.text
        show(messages(*ChatSamples.FINISHED.dropLast(1).toTypedArray()).copy(changing = ChatSamples.Q2.id))
        save("027", "Cycle:", "Editing your message", "All 51 tests pass.")
    }

    @Test
    fun theAgentThinks() {
        showWorking(
            *ChatSamples.FINISHED.take(4).toTypedArray(),
            ChatSamples.RUNNING,
            working(Now.Thinking, 8, "group"),
        )
        save("029", "use run stream for the working rows", "Thinking", "8s")
    }

    @Test
    fun theAgentWorks() {
        val lead = said("I’ll switch the rows and take the easing from the desktop source.", isAnswer = false)
        val check = "Both files are changed. Now I check it with the tests on both text sizes."
        showWorking(
            ChatSamples.RUNNING,
            ChatSamples.EXPLORED_4,
            lead,
            group(Activity.Edited to 2),
            said(check, isAnswer = false),
            working(Now.Doing(step(Step.Kind.Tool, title = "Running the iOS tests")), 134, "group"),
        )
        save("030", "Explored 4 files", lead.text, "Edited 2 files", check, "Running the iOS tests", "2m 14s")
        state =
            messages(ChatSamples.RUNNING, ChatSamples.EDITED_2_RAN_1, ChatSamples.BEING_WRITTEN, working(Now.Writing))
        save("031", "Edited 2 files, ran 1 command", "What changed:", "The snapshots are made aga")
    }

    @Test
    fun helpers() {
        val reading = SheetSamples.doing(Step.Kind.Read, "HomeRow.kt")
        val one = SheetSamples.helper("Check the Android rows", Step.State.Running, reading, seconds = 64)
        showWorking(
            asked("check that Android has the same rows"),
            group(Activity.Explored to 2),
            said("I’ll let a helper compare the two, and run the tests meanwhile.", isAnswer = false),
            Helpers("one", listOf(one.at(ChatSamples.NOW))),
            working(Now.Doing(step(Step.Kind.Tool, title = "Running the iOS tests")), 48, "group"),
        )
        save("037", "Check the Android rows", "Reading HomeRow.kt", "1m 04s", "Running the iOS tests", "48s")
        state =
            messages(
                asked("review the change from four sides before you open the pull request"),
                said("I’ll send out four helpers at the same time.", isAnswer = false),
                Helpers("four", SheetSamples.four.map { it.at(ChatSamples.NOW) }),
                working(Now.WaitingForHelpers(2), 72),
            )
        save("039", "4 helper agents", "1 done, 2 work, 1 failed", "Couldn’t find the folder", "Waiting for 2 helpers")
    }

    @Test
    fun whatGoesOnInTheBackground() {
        val review =
            said(
                "Two helpers review the change in the background. We can go on meanwhile; I’ll tell you what they " +
                    "find.",
            )
        val helpers =
            listOf(
                SheetSamples.speed.copy(startedAt = ChatSamples.NOW - 124_000),
                SheetSamples.accessibility.copy(startedAt = ChatSamples.NOW - 129_000),
            )
        show(
            messages(
                Background(helpers),
                asked("review the change while we go on with the search page"),
                group(Activity.Explored to 4),
                review,
                end(review),
            ),
        )
        save("040", "2 background agents", "Reading PuzzleGlyph.swift", "2m 04s", "Accessibility", "2m 09s")
        val preview = said("The preview runs. It keeps running while we go on, and I’ll tell you if it stops.")
        val tasks =
            listOf(
                BackgroundTask("dev", "pnpm dev", "pnpm dev", ChatSamples.NOW - 250_000, hasOutput = true),
                BackgroundTask("ci", "Watching the CI run", null, ChatSamples.NOW - 92_000),
            )
        state =
            messages(
                Background(tasks = tasks),
                asked("start the preview and keep it running"),
                group(Activity.Ran to 1),
                preview,
                end(preview),
            )
        save("041", "2 background tasks", "pnpm dev", "4m 10s", "Watching the CI run", "1m 32s")
    }

    private fun messages(
        background: Background,
        vararg items: ChatItem,
    ) = ChatContentState.Messages(ShownChat(ChatPage(items.toList(), startedAt = null, background)))

    @Test
    fun thinLines() {
        val views = said("…and the snapshots for the compact view are made again.")
        val search = said("Done. Search uses the same rows, so only the test names changed.")
        showWorking(
            views,
            end(views),
            turning(Turning.Change.MadeRoom),
            asked("now the same for the search page"),
            group(Activity.Explored to 5, Activity.Edited to 3),
            search,
            end(search),
            asked("and the archived ones?"),
            working(Now.MakingRoom, 14),
        )
        save("043", "Context compacted", "Explored 5 files, edited 3 files", "Compacting…", "14s")
        val plan = said("The plan has four steps. Nothing is changed yet.")
        val done = said("All four steps are done.")
        val note = said("“Working rows now move like on the Mac.”")
        title = SessionSamples.title
        state =
            messages(
                asked("plan it first"),
                turning(Turning.Change.ToMode(Turning.Mode.Plan)),
                group(Activity.Explored to 6),
                plan,
                Decided("decision", Answered.PlanReview(Answered.Outcome.Yes, null, plan.text)),
                turning(Turning.Change.ToMode(Turning.Mode.FullAccess)),
                group(Activity.Edited to 4, Activity.Ran to 3),
                done,
                end(done),
                turning(Turning.Change.ToModel("Sonnet 5.6")),
                asked("write the release note"),
                note,
                end(note),
            )
        save("044", "Switched to Plan", "Plan approved", "Switched to Sonnet 5.6", note.text)
    }

    @Test
    fun somethingNewerThanTheApp() {
        show(*ChatSamples.WITH_SOMETHING_NEW.toTypedArray())
        save("146", "It is already in the app.", "Update Zeros to see this message", "All 51 tests pass.")
    }

    private companion object {
        const val LOADED = 10_000L

        /** The keyboard of the drawings. */
        val KEYBOARD = 281.dp

        /** The samples of the sheets have a clock of their own. */
        fun Helper.at(now: Long) =
            copy(startedAt = startedAt - SheetSamples.NOW + now, endedAt = endedAt?.let { it - SheetSamples.NOW + now })
    }
}
