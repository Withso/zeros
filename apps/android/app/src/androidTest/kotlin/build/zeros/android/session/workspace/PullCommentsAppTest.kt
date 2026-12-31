package build.zeros.android.session.workspace

import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import androidx.activity.ComponentActivity
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isFocused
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
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SamplePull
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.SampleRequest
import build.zeros.android.cloud.text
import build.zeros.android.pressBack
import build.zeros.core.HttpRequest
import build.zeros.core.WireJson
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.util.Base64
import java.util.concurrent.atomic.AtomicBoolean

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
        expectedCount: String? = null,
    ) {
        app.start(restoration, browser, fontScale)
        tap(workspace.name)
        app.waitUntil { compose.onNodeWithText("zeros · $place").isDisplayed() }
        compose.onNodeWithContentDescription("More").performClick()
        tap("Workspace details")
        tap("#412 · Open")
        activity(expectedCount)
    }

    private fun activity(expectedCount: String? = null) {
        waitFor("Workspace status")
        compose.onNodeWithContentDescription("Show more").performSemanticsAction(SemanticsActions.Expand)
        if (expectedCount != null) waitFor(expectedCount)
        tap("Activity")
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
        open(expectedCount = "3")
        compose.onNodeWithText("Activity").assertIsDisplayed()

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
        waitFor("Activity")
        compose.pressBack()
        compose.pressBack()
        val tile = compose.onNode(hasContentDescription(PLACE, substring = true))
        app.waitUntil { tile.isDisplayed() }
        compose.onNode(hasSetTextAction()).performTextInput("can you fix this one?")
        app.keyboard = 281.dp
        save("composer-023-comment")
        app.closeKeyboard()
        app.waitUntil { compose.onAllNodes(hasSetTextAction() and isFocused()).fetchSemanticsNodes().isEmpty() }
        app.keyboard = 0.dp
        tile.performClick()
        waitFor(LAST)
        compose.pressBack()
        waitFor("Activity")
        compose.pressBack()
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
        waitFor("PuzzleGlyph.swift, line 17")
        compose.onNodeWithText(PLACE).assertDoesNotExist()
        tap("PuzzleGlyph.swift, line 17")
        waitFor("Add to chat")
        pull.threads.clear()
        compose.mainClock.advanceTimeBy(61_000)
        tap("Add to chat")
        waitFor("Added to chat")
        tap(NOTE)
        tap("Add to chat")
        waitFor("Activity")
        compose.pressBack()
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
        compose.onNodeWithText("No activity yet").assertIsDisplayed()
    }

    @Test
    fun addAllReportsHowManyCommentsFitInTheDraft() {
        repeat(101) { pull.comment("Ada", "Comment $it") }
        open()
        compose.onNodeWithContentDescription("Add all comments to chat").performClick()
        compose.onNodeWithText("Added 100 of 101 comments to chat").assertIsDisplayed()
        compose.pressBack()
        compose.pressBack()
        assertTrue(
            app.cloud.prompts.sent
                .isEmpty(),
        )
    }

    @Test
    fun anotherWorkspaceOpensTheAddressedDraftAndBackReturnsHere() {
        comments()
        val restore = StateRestorationTester(compose)
        open(restoration = restore)
        workspace.chats.first().isArchived = true
        compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        tap(PLACE)
        tap("Add to chat")
        waitFor("Add to a chat")
        val destination = app.cloud.asleep
        val rows = compose.onAllNodes(hasText(destination.chats.first().title))
        rows[rows.fetchSemanticsNodes().lastIndex].performClick()
        val tile = compose.onNode(hasContentDescription(PLACE, substring = true))
        app.waitUntil { tile.isDisplayed() }
        restore.emulateSavedInstanceStateRestore()
        app.waitUntil { tile.isDisplayed() }
        compose.pressBack()
        save("activity-return-to-source")
        compose.onNodeWithText("Activity").assertIsDisplayed()
        compose.onNodeWithText(PLACE).assertIsDisplayed()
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
        save("activity-other-chat")
        // The new session opens with the workspace overview above it.
        compose.onNodeWithText("Workspace status").assertIsDisplayed()
        compose.onNodeWithContentDescription("Close").performClick()
        compose.onNodeWithText("zeros · ${picked.title}").assertIsDisplayed()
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
        open(expectedCount = "$shown+")
        compose.onNodeWithText("Report.swift, line 1").assertIsDisplayed()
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
        assertTrue(name.boundsInRoot.bottom <= place.boundsInRoot.top)
        tap(location)
        waitFor("Add to chat")
        compose.onNodeWithText(location).assertIsDisplayed()
    }

    private fun sendOne(): String {
        compose.onNode(hasSetTextAction()).performTextInput("fix")
        compose.onNodeWithContentDescription("Send").performClick()
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        return sentDocument()
    }

    private fun sentDocument(): String {
        val parts =
            app.cloud.prompts.sent
                .single()
                .body
                .getValue("prompt")
                .jsonArray
        val resource = parts.mapNotNull { it.jsonObject["resource"] }.single().jsonObject
        return Base64.getDecoder().decode(resource.text("blob")).decodeToString()
    }

    private fun addFromHold() {
        compose.onNodeWithText(PLACE).performTouchInput { longClick() }
        tap("Add to chat")
        waitFor("Added to chat")
        compose.pressBack()
        compose.pressBack()
    }

    private val tile get() = compose.onNode(hasContentDescription(PLACE, substring = true))

    @Test
    fun reviewUndoAfterReadding() {
        comments()
        open()
        addFromHold()
        app.waitUntil { tile.isDisplayed() }
        compose.onNodeWithContentDescription("Remove Maya: use the shared timing").performClick()
        compose.onNodeWithContentDescription("More").performClick()
        tap("Workspace details")
        tap("#412 · Open")
        activity()
        waitFor(PLACE)
        addFromHold()
        compose.onNodeWithText("Undo", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        compose.onNode(hasSetTextAction()).performTextInput("fix")
        compose.onNodeWithContentDescription("Send").performClick()
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        assertEquals(
            1,
            app.cloud.prompts.sent.single().body.getValue("prompt").jsonArray.count {
                "resource" in
                    it.jsonObject
            },
        )
    }

    @Test
    fun replyThatFits() {
        pull.review("Maya", "changes_requested")
        pull.becomeReady()
        val log = "123456789 ".repeat(6000)
        val warning = "Keep the old column." + " More data".repeat(500)
        pull.thread(
            "ActivityLead.swift",
            42,
            "Maya" to "Check the migration",
            "Jonas" to warning,
            "Bot" to log,
            "Bot" to log,
            "Bot" to log,
            "Bot" to log.take(8300),
        )
        open()
        addFromHold()
        app.waitUntil { tile.isDisplayed() }
        val document = sendOne()
        assertTrue(warning in document)
        assertFalse("omitted" in document)
        val request =
            app.cloud.prompts.sent
                .single()
                .body
                .toString()
        assertTrue(request.encodeToByteArray().size <= 256 * 1024)
    }

    @Test
    fun reviewLongThreadSend() {
        pull.review("Maya", "changes_requested")
        pull.becomeReady()
        val body = "123456789 ".repeat(6000)
        pull.thread("ActivityLead.swift", 42, "Maya" to body, "First" to body, "Second" to body, "Last" to body)
        open()
        addFromHold()
        app.waitUntil { tile.isDisplayed() }
        compose.onNode(hasSetTextAction()).performTextInput("fix")
        compose.onNodeWithContentDescription("Send").performClick()
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty() ||
                compose
                    .onNodeWithText(
                        "Too large to send",
                    ).isDisplayed()
        }
        assertEquals(1, app.cloud.prompts.sent.size)
        val document = sentDocument()
        assertTrue(body in document)
        assertTrue("1 earlier reply omitted" in document)
        assertTrue("**First**" !in document && "**Second**" in document && "**Last**" in document)
        val request =
            app.cloud.prompts.sent
                .single()
                .body
        assertTrue(request.toString().encodeToByteArray().size <= 256 * 1024)
        val bubble = request.getValue("bubble").jsonObject
        val file =
            bubble
                .getValue("attachments")
                .jsonArray
                .single()
                .jsonObject
        val segment =
            bubble
                .getValue("segments")
                .jsonArray
                .first()
                .jsonObject
        assertEquals(document.encodeToByteArray().size.toString(), file.text("size"))
        assertEquals(file.text("attachmentId"), segment.text("attachmentId"))
    }

    private fun assertSavedWords() {
        val original = compose.onNodeWithText("use the shared timing from", substring = true)
        app.waitUntil { original.isDisplayed() }
        // AnswerWords puts invisible joiners on both sides of inline code.
        val shown =
            original
                .fetchSemanticsNode()
                .config[SemanticsProperties.Text]
                .single()
                .text
        assertEquals(FIRST.replace("`", ""), shown.replace("\u2060", ""))
    }

    private fun openEditedComment(restore: StateRestorationTester? = null) {
        comments()
        open(restoration = restore)
        addFromHold()
        app.waitUntil { tile.isDisplayed() }
        val row = pull.threads.first()
        val messages = row.getValue("comments").jsonArray
        val edited = JsonObject(messages.first().jsonObject + ("body" to JsonPrimitive("the newer words")))
        pull.threads[0] = JsonObject(row + ("comments" to JsonArray(listOf(edited) + messages.drop(1))))
        tile.performClick()
        save("activity-attached-thread")
        compose.onNodeWithText(LAST).assertIsDisplayed()
        assertSavedWords()
    }

    @Test
    fun reviewExplicitUpdate() {
        openEditedComment()
        compose.pressBack()
        waitFor("the newer words")
        addFromHold()
        assertTrue("the newer words" in sendOne())
    }

    @Test
    fun reviewEditedAfterAttach() {
        val restore = StateRestorationTester(compose)
        openEditedComment(restore)
        restore.emulateSavedInstanceStateRestore()
        waitFor(LAST)
        assertSavedWords()
        compose.pressBack()
        waitFor("Activity")
        compose.pressBack()
        compose.pressBack()
        assertTrue(sendOne().contains(FIRST))
    }

    @Test
    fun indentedExample() {
        pull.review("Maya", "changes_requested")
        pull.becomeReady()
        val example = "    <!-- keep -->\n    <img src=\"example.png\">  "
        pull.thread("ActivityLead.swift", 42, "Maya" to example, "Jonas" to "    <!-- reply -->  ")
        open()
        addFromHold()
        app.waitUntil { tile.isDisplayed() }
        tile.performClick()
        waitFor("Add to chat")
        compose.onNodeWithText("<!-- keep -->", substring = true).assertIsDisplayed()
        compose.onNodeWithText("<!-- reply -->", substring = true).assertIsDisplayed()
        compose.pressBack()
        waitFor("Activity")
        compose.pressBack()
        compose.pressBack()
        val document = sendOne()
        assertTrue("\n$example\n" in document)
        assertTrue("\n>     <!-- reply -->  \n" in document)
    }

    @Test
    fun reviewHtmlAndCode() {
        pull.review("Maya", "changes_requested")
        pull.becomeReady()
        pull.thread(
            "ActivityLead.swift",
            42,
            null to
                "<!-- private -->\n<details><summary>Fix this</summary>See below</details>\n\n```suggestion\n<!-- keep -->\n<img src=\"example.png\">\n```",
        )
        open()
        tap(PLACE)
        waitFor("Add to chat")
        compose.waitForIdle()
        app.waitUntil { compose.onNodeWithText("<!-- keep -->", substring = true).isDisplayed() }
        compose.onNodeWithText("<img src=\"example.png\">", substring = true).assertIsDisplayed()
        tap("Add to chat")
        waitFor("Added to chat")
        compose.pressBack()
        compose.pressBack()
        val sent = sendOne()
        assertTrue("<!-- keep -->\n<img src=\"example.png\">" in sent)
        assertFalse("private" in sent)
    }

    @Test
    fun readOnlyRefusalHidesCommentsWithoutAnError() {
        comments()
        open()
        val get = app.cloud.routes.getValue(GITHUB)
        app.cloud.routes[GITHUB] = {
            if (it.body.text("op") == "gh.prInlineReview") throw SampleRefusal(409, "workspace_read_only")
            get(it)
        }
        compose.mainClock.advanceTimeBy(61_000)
        waitFor("Only people who can edit this workspace see its checks and reviews")
        compose.onNodeWithText("Activity").assertDoesNotExist()
        compose.onNodeWithText("Try again").assertDoesNotExist()
    }

    @Test
    fun disconnectClosesTheReaderAndDropsLoadedComments() {
        comments()
        open()
        tap(PLACE)
        waitFor(LAST)
        app.cloud.github.isConnected = false
        compose.mainClock.advanceTimeBy(61_000)
        app.waitUntil { !compose.onNodeWithText(LAST).isDisplayed() }
        compose.onNodeWithText("Activity").assertDoesNotExist()
        compose.onNodeWithText(NOTE).assertDoesNotExist()
    }

    @Test
    fun reviewFileInFlight() {
        comments()
        app.start()
        waitFor(workspace.name)
        val context = compose.activity
        val folder = context.cacheDir.resolve("shared/review-file").apply { mkdirs() }
        try {
            val file = folder.resolve("test.txt").apply { writeText("Sample text") }
            sendWhileUploading(FileProvider.getUriForFile(context, "${context.packageName}.shared", file))
        } finally {
            folder.deleteRecursively()
        }
    }

    private fun sendWhileUploading(uri: Uri) {
        val write = app.cloud.operations.getValue("attachment.write")
        val blocked = AtomicBoolean()
        app.cloud.operations["attachment.write"] = { _, _ ->
            blocked.set(true)
            throw SampleRefusal(503, "BUSY")
        }
        val intent =
            Intent(Intent.ACTION_SEND)
                .setType("text/plain")
                .putExtra(Intent.EXTRA_STREAM, uri)
                .putExtra(Intent.EXTRA_TEXT, "read this")
        compose.runOnUiThread { app.share.take(intent) }
        tap("Working rows")
        waitFor("zeros · Working rows")
        // The shared text can enable Send before the file has reached the field.
        app.waitUntil { blocked.get() && compose.onNodeWithText("test.txt").isDisplayed() }
        app.waitUntil { compose.onNodeWithContentDescription("Send").isDisplayed() }
        app.closeKeyboard()
        compose.onNodeWithContentDescription("Send").performClick()
        compose.waitForIdle()
        val prompts = app.cloud.prompts.sent
        assertTrue("Sent before the upload finished", prompts.isEmpty())
        compose.onNodeWithContentDescription("More").performClick()
        tap("Workspace details")
        tap("#412 · Open")
        activity()
        waitFor(PLACE)
        compose.onNodeWithText(PLACE).performTouchInput { longClick() }
        tap("Add to chat")
        waitFor("Added to chat")
        assertTrue("Adding a comment released the waiting message", prompts.isEmpty())
        app.cloud.operations["attachment.write"] = write
        compose.mainClock.advanceTimeBy(15000)
        compose.waitForIdle()
        app.waitUntil { prompts.isNotEmpty() }
        val sent = prompts.single()
        assertEquals(
            "test.txt",
            sent.attachments
                ?.jsonArray
                ?.single()
                ?.jsonObject
                ?.text("name"),
        )
        val payload = sent.body.getValue("prompt").jsonArray
        assertTrue("The later comment went with the file", payload.none { "resource" in it.jsonObject })
        compose.pressBack()
        compose.pressBack()
        app.waitUntil { tile.isDisplayed() }
    }

    @Test
    fun reviewSecondRepository() {
        comments()
        val other = SamplePull(599, workspace, "Docs", repository = "other/docs")
        other.thread(
            "ActivityLead.swift",
            42,
            "Reviewer" to "docs only",
            null to "docs reply",
            bots = setOf("Reviewer"),
            side = "LEFT",
            startLine = 40,
        )
        other.viewer = "reviewer"
        other.annotations +=
            buildJsonObject {
                put("id", "1:0")
                put("path", "ActivityLead.swift")
                put("startLine", 40)
                put("endLine", 42)
                put("level", "notice")
                put("title", "Hint")
                put("message", "From a check")
                put("source", "Checks")
                put("url", JsonNull)
                put("commitSha", other.head)
            }
        app.cloud.github.open(workspace, other)
        app.start(browser = browser)
        tap(workspace.name)
        waitFor("zeros · Working rows")
        compose.onNodeWithContentDescription("More").performClick()
        tap("Workspace details")
        tap("#599 · Open")
        activity()
        waitFor("docs only")
        compose.onNodeWithText("From a check").assertDoesNotExist()
        assertTrue(links.isEmpty())
        tap(PLACE)
        waitFor("docs reply")
        waitFor("Deleted account")
        tap("Add to chat")
        waitFor("Added to chat")
        compose.pressBack()
        compose.pressBack()
        app.waitUntil { tile.isDisplayed() }
        tile.performClick()
        waitFor("docs reply")
        assertTrue(links.isEmpty())
        compose.pressBack()
        waitFor("Activity")
        compose.pressBack()
        compose.pressBack()
        val document = sendOne()
        assertTrue(document.startsWith("# GitHub PR other/docs#599 thread comment by Reviewer (bot)"))
        assertTrue("ActivityLead.swift:40–42` (removed side)" in document)
        assertTrue("**Deleted account**:" in document)
    }

    @Test
    fun reviewCanonical() {
        comments()
        val get = app.cloud.routes.getValue(GITHUB)
        app.cloud.routes[GITHUB] = { request ->
            val result = get(request)
            WireJson.parseToJsonElement(result.toString().replace("withso/zeros", "WithSo/Zeros")).jsonObject
        }
        open()
        addFromHold()
        app.waitUntil { tile.isDisplayed() }
        assertTrue(sendOne().contains("WithSo/Zeros#412"))
    }

    private fun refusal(viewer: Boolean): String? {
        val target = if (viewer) app.cloud.viewOnly else workspace
        val params = if (viewer) "{}" else """{"prNumber":412}"""
        val body = """{"op":"gh.prInlineReview","params":$params}"""
        val request =
            SampleRequest(
                HttpRequest(
                    "POST",
                    "https://example.org/v1/cloud-v2/workspaces/${target.id}/github",
                    body = body.encodeToByteArray(),
                ),
            )
        return try {
            runBlocking { app.cloud.routes.getValue(GITHUB)(request) }
            null
        } catch (refused: SampleRefusal) {
            refused.code
        }
    }

    @Test fun reviewViewerRefusal() {
        assertEquals("workspace_read_only", refusal(true))
    }

    @Test fun reviewMissingCheckout() {
        workspace.fields["branch"] = JsonNull
        assertEquals("github_checkout_unavailable", refusal(false))
    }
}
