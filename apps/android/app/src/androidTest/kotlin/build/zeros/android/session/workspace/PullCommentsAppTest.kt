package build.zeros.android.session.workspace

import android.content.ClipboardManager
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.pressBack
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.util.Base64

private const val PLACE = "ActivityLead.swift, line 42"
private const val FIRST = "use the shared timing from `Easing`, not a number of its own"
private const val REPLY = "it is 40 ms slower there, is that fine?"
private const val LAST = "yes, the Mac has the same"
private const val NOTE = "Looks good on my phone. The rows no longer jump when the agent stops."
private const val GITHUB = "POST /v1/cloud-v2/workspaces/{id}/github"

@RunWith(AndroidJUnit4::class)
class PullCommentsAppTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val workspace = app.cloud.running
    private val pull = app.cloud.github.of(workspace)

    private fun comments() {
        pull.review("Maya", "changes_requested")
        pull.becomeReady()
        pull.thread("ios/App/ActivityLead.swift", 42, "Maya" to FIRST, "Jonas" to REPLY, "Maya" to LAST)
        pull.thread("PuzzleGlyph.swift", 17, "Maya" to "this runs on every frame, can it stay outside of the body?")
        pull.thread("Old.swift", 4, "Ada" to "resolved", resolved = true)
        pull.thread("Old.swift", 5, "Ada" to "outdated", outdated = true)
        pull.comment("Jonas", NOTE)
    }

    private val links = mutableListOf<String>()
    private val browser =
        object : UriHandler {
            override fun openUri(uri: String) {
                links += uri
            }
        }

    private fun open(
        place: String = "Working rows",
        restoration: StateRestorationTester? = null,
        fontScale: Float? = null,
    ) {
        app.start(restoration, browser, fontScale)
        tap(workspace.name)
        app.waitUntil { compose.onNodeWithText("zeros · $place").isDisplayed() }
        compose.onNodeWithContentDescription("More").performClick()
        tap("Workspace details")
        tap("#412 · Open")
        waitFor("Changes requested")
    }

    private fun waitFor(text: String) = app.waitUntil { compose.onNodeWithText(text).isDisplayed() }

    private fun tap(text: String) {
        waitFor(text)
        compose.onNodeWithText(text).performClick()
    }

    private fun save(name: String) {
        compose.waitForIdle()
        Screenshots.save(compose.onAllNodes(isRoot())[0].captureToImage().asAndroidBitmap(), name)
    }

    @Test
    fun holdReadAttachReopenAndSend() {
        comments()
        open()
        compose.onNodeWithText("Comments").assertIsDisplayed()
        compose.onNodeWithText("3").assertIsDisplayed()
        compose.onNodeWithText(NOTE).assertIsDisplayed()
        compose.onNodeWithText("resolved").assertDoesNotExist()
        compose.onNodeWithText("outdated").assertDoesNotExist()
        save("session-155")
        val row = compose.onNode(hasText(PLACE) and hasText("2 replies"))
        assertEquals(
            listOf("Add to chat", "Copy", "Open on GitHub"),
            row.fetchSemanticsNode().config[SemanticsActions.CustomActions].map { it.label },
        )
        row.performTouchInput { longClick(percentOffset(.286f, .60f)) }
        waitFor("Add to chat")
        compose.onNodeWithText("Copy").assertIsDisplayed()
        compose.onNodeWithText("Open on GitHub").assertIsDisplayed()
        save("session-156")
        tap("Add to chat")
        waitFor("Added to chat")
        row.performClick()
        waitFor(REPLY)
        waitFor(LAST)
        save("session-157")
        tap("Add to chat")
        waitFor("Comments")
        compose.pressBack()
        val tile = compose.onNode(hasContentDescription(PLACE, substring = true))
        app.waitUntil { tile.isDisplayed() }
        compose.onNode(hasSetTextAction()).performTextInput("can you fix this one?")
        app.keyboard = 281.dp
        save("composer-023-comment")
        // Android may still be dismissing the previous keyboard just after focus.
        SystemClock.sleep(1_000)
        app.keyboard = 0.dp
        tile.performClick()
        waitFor(LAST)
        compose.pressBack()
        waitFor("Comments")
        compose.pressBack()
        app.waitUntil { tile.isDisplayed() }
        compose.onNodeWithContentDescription("Send").performClick()
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        val sent =
            app.cloud.prompts.sent
                .single()
        assertSame(workspace.chats.first(), sent.chat)
        val resource =
            sent.body
                .getValue("prompt")
                .jsonArray
                .single {
                    "resource" in it.jsonObject
                }.jsonObject
                .getValue("resource")
                .jsonObject
        val document = Base64.getDecoder().decode(resource.text("blob")).decodeToString()
        assertTrue(document.contains(FIRST))
        assertTrue(document.endsWith("## Replies\n\n**Jonas**:\n> $REPLY\n\n**Maya**:\n> $LAST\n"))
    }

    @Test
    fun aMissingInlineReadLeavesTheOtherWords() {
        comments()
        val answer = app.cloud.routes.getValue(GITHUB)
        app.cloud.routes[GITHUB] = {
            if (it.body.text("op") == "gh.prInlineReview") throw SampleRefusal(422, "invalid_input")
            answer(it)
        }
        open()
        compose.onNodeWithText(PLACE).assertDoesNotExist()
        tap(NOTE)
        waitFor("Comment")
        waitFor("Add to chat")
    }

    @Test
    fun aRefreshLeavesTheHeldCommentAndOpenThreadAlone() {
        comments()
        open()
        compose.onNodeWithText(PLACE).performTouchInput { longClick() }
        waitFor("Copy")
        pull.threads.removeAt(0)
        compose.mainClock.advanceTimeBy(61_000)
        tap("Copy")
        val clipboard = compose.activity.getSystemService(ClipboardManager::class.java)
        assertEquals(
            FIRST,
            clipboard.primaryClip
                ?.getItemAt(0)
                ?.text
                ?.toString(),
        )
        waitFor("2")
        compose.onNodeWithText(PLACE).assertDoesNotExist()
        tap("PuzzleGlyph.swift, line 17")
        waitFor("Add to chat")
        pull.threads.clear()
        compose.mainClock.advanceTimeBy(61_000)
        tap("Add to chat")
        waitFor("Added to chat")
        tap(NOTE)
        tap("Add to chat")
        waitFor("Comments")
        compose.pressBack()
        compose.onNode(hasSetTextAction()).performTextInput("read both")
        compose.onNodeWithContentDescription("Send").performClick()
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        val parts =
            app.cloud.prompts.sent
                .single()
                .body
                .getValue("prompt")
                .jsonArray
        val files = parts.mapNotNull { it.jsonObject["resource"]?.jsonObject?.text("blob") }
        val words = files.map { Base64.getDecoder().decode(it).decodeToString() }
        assertEquals(2, words.size)
        assertTrue(words.first().contains("runs on every frame"))
        assertTrue(words.last().contains(NOTE))
        val reads =
            app.cloud.requests
                .filter { it.route == GITHUB }
                .map { it.body.text("op") }
        assertEquals(reads.count { it == "gh.prReviews" }, reads.count { it == "gh.prInlineReview" })
    }

    @Test
    fun afterRestoringTheSheetTheTileOpensGithubOnlyWhenTheThreadIsGone() {
        comments()
        val restore = StateRestorationTester(compose)
        open(restoration = restore)
        tap(PLACE)
        waitFor(LAST)
        restore.emulateSavedInstanceStateRestore()
        waitFor(LAST)
        tap("Add to chat")
        waitFor("Added to chat")
        compose.pressBack()
        val tile = compose.onNode(hasContentDescription(PLACE, substring = true))
        app.waitUntil { tile.isDisplayed() }
        assertTrue(links.isEmpty())
        pull.threads.clear()
        tile.performClick()
        app.waitUntil { links.isNotEmpty() }
        assertTrue(links.single().endsWith("/pull/412#discussion_r100"))
        app.waitUntil { tile.isDisplayed() }
    }

    @Test
    fun aReviewWithWordsIsReadableWhileAsleepAndCanOnlyBeReadAfterArchiving() {
        pull.review("Maya", "changes_requested", "please **fix** this")
        pull.becomeReady()
        app.cloud.sleep(workspace)
        open("Asleep")
        val row = compose.onNodeWithText("please fix this")
        row.assertIsDisplayed()
        workspace.fields["archivedAt"] = JsonPrimitive("2026-01-15T09:12:01.000Z")
        app.cloud.change(workspace)
        app.waitUntil { row.fetchSemanticsNode().config[SemanticsActions.CustomActions].size == 2 }
        row.performTouchInput { longClick() }
        waitFor("Copy")
        compose.onNodeWithText("Add to chat").assertDoesNotExist()
        tap("Open on GitHub")
        assertTrue(links.single().endsWith("/pull/412#pullrequestreview-1"))
        row.performClick()
        waitFor("Comment")
        compose.onNodeWithText("Add to chat").assertDoesNotExist()
    }

    @Test
    fun noHeadingForEmptyOrResolvedConversations() {
        pull.review("Maya", "changes_requested", "<!-- hidden -->")
        pull.becomeReady()
        pull.thread("Old.swift", 4, "Ada" to "resolved", resolved = true)
        open()
        compose.onNodeWithText("Comments").assertDoesNotExist()
    }

    @Test
    fun whenTheChatWasClosedOnAnotherPhoneThePersonPicksAnother() {
        comments()
        open()
        workspace.chats.first().isArchived = true
        compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        tap(PLACE)
        tap("Add to chat")
        waitFor("Add to a chat")
        compose.onNodeWithText("Working rows").assertDoesNotExist()
        val picked = workspace.chats[1]
        tap(picked.title)
        waitFor("Added to chat")
        compose.pressBack()
        waitFor("zeros · ${picked.title}")
        compose.onNode(hasContentDescription(PLACE, substring = true)).assertIsDisplayed()
        compose.onNode(hasSetTextAction()).performTextInput("read this")
        compose.onNodeWithContentDescription("Send").performClick()
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        assertSame(
            picked,
            app.cloud.prompts.sent
                .single()
                .chat,
        )
    }

    @Test
    fun aBotReportWithLongWordsHasABoundedPreviewAndCopiesAsWritten() {
        val word = "x".repeat(60_000)
        pull.review("Maya", "changes_requested")
        pull.becomeReady()
        pull.thread("Large.swift", 1, "bot[bot]" to word)
        val replies = Array(50) { "bot[bot]" to "Reply ${it + 1}" }
        repeat(100) { pull.thread("Report.swift", it + 1, "bot[bot]" to "one", *replies) }
        val shown =
            pull
                .inlineReview()
                .getValue("threads")
                .jsonArray.size
        assertTrue(shown < pull.threads.size)
        open()
        compose.onNodeWithText("$shown+").assertIsDisplayed()
        val row = compose.onNodeWithText("Large.swift, line 1")
        row.assertIsDisplayed()
        row.performTouchInput { longClick() }
        tap("Copy")
        val clipboard = compose.activity.getSystemService(ClipboardManager::class.java)
        assertEquals(
            word,
            clipboard.primaryClip
                ?.getItemAt(0)
                ?.text
                ?.toString(),
        )
        row.performClick()
        waitFor("Add to chat")
        compose.pressBack()
        compose.onNode(hasText("Report.swift, line 1") and hasText("49+ replies")).assertIsDisplayed()
        tap("Report.swift, line 1")
        waitFor("Add to chat")
        compose.onNodeWithContentDescription("Show more").performSemanticsAction(SemanticsActions.Expand)
        // The reader lays out Markdown off the main thread, so a reply can grow while scrolling.
        app.waitUntil {
            compose.onNode(hasScrollToIndexAction()).performScrollToIndex(49)
            compose.onNodeWithText("Reply 49").isDisplayed()
        }
        compose.onNodeWithText("Reply 50").assertDoesNotExist()
        compose.onNodeWithText("Open on GitHub").assertDoesNotExist()
    }

    @Test
    fun aLongNameAndFileHaveTheirOwnRoomAtDoubleTextSize() {
        pull.becomeReady()
        val author = "example".repeat(5)
        val file = "ReviewCommentWithALongFileName.swift"
        val location = "$file, line 42"
        pull.review("Maya", "changes_requested")
        pull.thread(file, 42, author to "check this line")
        open(fontScale = 2f)
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText(location))
        val name = compose.onNodeWithText(author, useUnmergedTree = true).fetchSemanticsNode()
        val place = compose.onNodeWithText(location, useUnmergedTree = true).fetchSemanticsNode()
        assertTrue(name.layoutInfo.isPlaced && place.layoutInfo.isPlaced)
        assertTrue(name.boundsInRoot.right <= place.boundsInRoot.left)
        tap(location)
        waitFor("Add to chat")
        compose.onNodeWithText(location).assertIsDisplayed()
    }
}
