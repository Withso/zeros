package build.zeros.android.newchat

import android.app.Activity
import android.app.Instrumentation.ActivityResult
import android.content.Intent
import android.os.SystemClock
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.runner.intent.IntentStubberRegistry
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleChat
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.text
import build.zeros.android.pressBack
import build.zeros.android.session.above.AboveFlow
import build.zeros.android.session.composer.OtherApp
import build.zeros.android.touch
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.util.Base64
import java.util.UUID
import java.util.concurrent.CountDownLatch

@RunWith(AndroidJUnit4::class)
class NewChatFlowTest : AboveFlow() {
    private fun newChat(menu: String = workspace.name) {
        press(menu)
        press("New chat")
        waitFor(hasText("Plan, ask, build…"))
        compose.onNode(hasContentDescription("Close")).assertIsDisplayed()
        compose.onNodeWithText("New chat").assertIsDisplayed()
    }

    @Test
    fun closingWhileTheOnlyFileIsStillBeingCopiedKeepsItsDraft() {
        val provider = OtherApp(compose.activity.cacheDir.resolve("files"))
        app.resolver = provider.resolver
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        newChat()
        val file = provider.offer("Release".encodeToByteArray(), "Changes.txt", "text/plain")
        provider.gate = CountDownLatch(1)
        IntentStubberRegistry.load { intent ->
            if (intent.action != Intent.ACTION_OPEN_DOCUMENT) return@load null
            ActivityResult(Activity.RESULT_OK, Intent().setData(file.uri))
        }
        try {
            press("Add photos or files")
            press("Files")
            app.waitUntil { provider.opened.isNotEmpty() }
            press("Close")
            waitFor(hasText("zeros · Working rows"))
        } finally {
            provider.gate.countDown()
            IntentStubberRegistry.reset()
        }
        press(workspace.name)
        press("All chats")
        val draft = SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Unsent draft")
        waitFor(draft)
        compose.onNode(draft).performClick()
        waitFor(hasContentDescription("Close"))
        app.waitUntil {
            app.drafts.unsent.value.values
                .singleOrNull()
                ?.tiles
                ?.size == 1
        }
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        assertTrue("Changes.txt" in prompts.single().body.toString())
        assertTrue(prompts.single().chat !== chat)
    }

    @Test
    fun closingReturnsToTheSameDraftAndOnlyWrittenChatsRemain() {
        open()
        write("Keep this here")
        app.closeKeyboard()
        newChat()
        press("Close")
        waitFor(hasText("Keep this here"))
        newChat("More")
        write("Another idea")
        press("Close")
        waitFor(hasText("Keep this here"))
        press(workspace.name)
        press("All chats")
        val draft = SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Unsent draft")
        waitFor(draft and hasText("Another idea"))
        compose.onNode(draft).performClick()
        waitFor(hasContentDescription("Close"))
        field.assertTextContains("Another idea").performTextInput(" here")
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Another idea here", prompts.single().text)
        assertEquals(5, workspace.chats.size)
        assertEquals(
            "Keep this here",
            app.drafts.all.value.entries
                .single { it.key.chatId == chat.id }
                .value.words.text,
        )
    }

    @Test
    fun theLatestAgentWithoutAModelUsesItsOwnConfirmedDefault() {
        val question = SampleMessages.person("Check the patch", turn = "completed")
        val recent =
            SampleChat(
                UUID.randomUUID().toString(),
                "Another task",
                Instant.now(),
                listOf(question, SampleMessages.agent("Looks good")),
                agentId = "codex",
            )
        workspace.chats = listOf(recent) + workspace.chats
        open()
        newChat()
        waitFor(hasText("GPT"))
        send("Check the timings")
        app.waitUntil { prompts.isNotEmpty() }
        val message = prompts.single()
        assertEquals("codex", message.body.text("agentId"))
        assertEquals("gpt", message.body.text("model"))
        assertEquals("high", message.body.text("effort"))
        assertEquals("Check the timings", message.text)
    }

    @Test
    fun onlyTheSelectedAgentAndModeReceiveTheFirstMessage() {
        open()
        newChat()
        press("Opus 5.6")
        press("Claude Code")
        press("Codex")
        press("GPT")
        compose.onNodeWithText("Effort", substring = true).performClick()
        press("Medium")
        press("GPT")
        press("Full access")
        press("Plan, Reads and plans, changes nothing")
        write("Compare both phones")
        compose.onNode(hasContentDescription("Send")).performSemanticsAction(SemanticsActions.OnClick) { tap ->
            assertTrue(tap())
            assertTrue(tap())
        }
        app.waitUntil { prompts.isNotEmpty() }
        val body = prompts.single().body
        assertEquals("codex", body.text("agentId"))
        assertEquals("gpt", body.text("model"))
        assertEquals("medium", body.text("effort"))
        assertEquals("plan", body.text("permissionMode"))
    }

    @Test
    fun aSecondTapAfterTheFirstSendDoesNotStopTheNewChat() {
        open()
        newChat()
        write("Check the timing")
        app.closeKeyboard()
        val send = compose.onNode(hasContentDescription("Send")).assertIsEnabled()
        val point = send.fetchSemanticsNode().boundsInWindow.center
        val sent = compose.touch(point, SystemClock.uptimeMillis())
        app.waitUntil { prompts.singleOrNull()?.state == "accepted" }
        val first = prompts.single()
        assertTrue(first.chat !== chat)
        val stop = hasContentDescription("Stop the agent")
        waitFor(stop)
        compose.onNode(hasContentDescription("Close")).assertDoesNotExist()
        val button = compose.onNode(stop).assertIsDisplayed().assertIsEnabled()
        assertTrue(button.fetchSemanticsNode().boundsInWindow.contains(point))

        // The window can deliver the second touch after the field has been replaced.
        val released = compose.touch(point, sent + 380)
        compose.mainClock.advanceTimeBy(600)
        compose.waitForIdle()
        assertEquals(LiveState.Working, first.chat.state)
        assertFalse(app.cloud.requests.any { it.path.endsWith("/prompts/stop") })
        compose.touch(point, released + 600)
        app.waitUntil { first.chat.state == LiveState.Idle }
        assertTrue(first.cancelRequested)
        assertEquals(1, app.cloud.requests.count { it.path.endsWith("/prompts/stop") })
        assertEquals(1, prompts.size)
    }

    @Test
    fun anotherTapWhileUploadingStillSendsTheFirstMessageOnce() {
        pendingFile { point, up ->
            compose.touch(point, up + 300)
            compose.onNode(hasContentDescription("Waits for the upload")).assertIsDisplayed()
        }
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Read the notes", prompts.single().shown)
        assertTrue("notes.txt" in prompts.single().body.toString())
    }

    @Test
    fun aLaterTapCancelsTheUploadWait() {
        pendingFile { point, up -> compose.touch(point, up + 500) }
        field.assertTextContains("Read the notes")
        assertTrue(prompts.isEmpty())
    }

    @Test
    fun accessibilityCanCancelTheUploadWaitImmediately() {
        pendingFile { _, _ -> press("Waits for the upload") }
        field.assertTextContains("Read the notes")
        assertTrue(prompts.isEmpty())
    }

    private fun pendingFile(secondTap: (Offset, Long) -> Unit) {
        val provider = OtherApp(compose.activity.cacheDir.resolve("files"))
        app.resolver = provider.resolver
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        newChat()
        val respond = app.cloud.answers.getValue("WORKSPACE_REQUEST")
        var release: (() -> Unit)? = null
        app.cloud.answers["WORKSPACE_REQUEST"] = { frame ->
            if (frame.text("op") == "attachment.write") release = { respond(frame) } else respond(frame)
        }
        val file = provider.offer("Read this".encodeToByteArray(), "notes.txt", "text/plain")
        IntentStubberRegistry.load { intent ->
            if (intent.action != Intent.ACTION_OPEN_DOCUMENT) return@load null
            ActivityResult(Activity.RESULT_OK, Intent().setData(file.uri))
        }
        try {
            press("Add photos or files")
            press("Files")
            app.waitUntil { release != null }
        } finally {
            IntentStubberRegistry.reset()
        }
        write("Read the notes")
        app.closeKeyboard()
        val point =
            compose
                .onNode(hasContentDescription("Send"))
                .fetchSemanticsNode()
                .boundsInWindow.center
        val up = compose.touch(point, SystemClock.uptimeMillis())
        val waiting = hasContentDescription("Waits for the upload")
        waitFor(waiting)
        assertTrue(
            compose
                .onNode(waiting)
                .fetchSemanticsNode()
                .boundsInWindow
                .contains(point),
        )
        secondTap(point, up)
        compose.runOnIdle { checkNotNull(release).invoke() }
        waitUntilGone(waiting)
        compose.waitForIdle()
    }

    @Test
    fun coldRestartKeepsCloseAndReturnsToTheOriginalDraft() {
        open()
        write("Source draft")
        app.closeKeyboard()
        newChat()
        write("Another question")
        compose.mainClock.advanceTimeBy(2000)
        app.resetPhone()
        waitFor(hasText(workspace.name))
        press(workspace.name)
        waitFor(hasText("Another question") and hasSetTextAction())
        compose.onNode(hasContentDescription("Close")).assertIsDisplayed().performClick()
        waitFor(hasText("Source draft") and hasSetTextAction())
        compose.onNodeWithText("zeros · Working rows").assertIsDisplayed()
    }

    @Test
    fun aRestoredNewChatWaitsForSendBeforeWakingTheWorkspace() {
        val asleep = app.cloud.asleep
        asleep.fields["wakesOnUseUntil"] = JsonPrimitive("2000-01-01T00:00:00Z")
        app.resetPhone()
        waitFor(hasText(asleep.name))
        open(asleep)
        newChat("More")
        write("Review changes")
        compose.mainClock.advanceTimeBy(3000)
        app.resetPhone()
        waitFor(hasText(asleep.name))
        press(asleep.name)
        waitFor(hasText("Review changes") and hasSetTextAction())
        write(" again")
        compose.mainClock.advanceTimeBy(3000)
        compose.waitForIdle()
        assertFalse(app.cloud.requests.any { it.path.endsWith("/start") && asleep.id in it.path })
        compose.onNode(hasContentDescription("Close")).assertIsDisplayed()
        press("Send")
        app.waitUntil { asleep.state == WorkspaceState.Starting }
        compose.runOnIdle { app.cloud.wake(asleep) }
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Review changes again", prompts.single().shown)
    }

    @Test
    fun aShortcutAwayFromAnEmptySideChatLeavesNoHistoryOnThePhone() {
        open()
        write("Original words")
        app.closeKeyboard()
        val answer = hasText("Cycle:", substring = true) and !hasSetTextAction()
        compose.onNode(answer).performTouchInput { longClick() }
        press("Side chat from here")
        waitFor(hasContentDescription("Close"))
        val target = "cloud/${SampleAccount.ORGANIZATION}/${workspace.id}/${chat.id}"
        compose.runOnUiThread { app.share.take(Intent(Intent.ACTION_MAIN).putExtra(Intent.EXTRA_SHORTCUT_ID, target)) }
        waitFor(hasText("Original words") and hasSetTextAction())
        compose.mainClock.advanceTimeBy(2000)
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        field.assertTextContains("Original words")
        assertTrue(
            app.drafts.all.value.values
                .none { it.handoff != null },
        )
        assertEquals(1, app.drafts.unsent.value.size)
    }

    @Test
    fun theWorkspacePickerKeepsAnAttachedChatAcrossColdRestart() {
        open()
        newChat()
        press("Add photos or files")
        for (name in listOf("File from the repository", "Pull request", "Commands and skills")) {
            compose.onAllNodesWithText(name, useUnmergedTree = true)[0].assertIsDisplayed()
        }
        compose.onAllNodesWithText("Another chat", useUnmergedTree = true)[0].performClick()
        waitFor(hasText("This workspace"))
        press("Working rows")
        press("Add 1 chat")
        waitUntilGone(hasText("This workspace"))
        waitFor(hasText("Working rows"))
        compose.mainClock.advanceTimeBy(2000)
        app.resetPhone()
        waitFor(hasText(workspace.name))
        press(workspace.name)
        waitFor(hasText("Working rows"))
        compose.onNode(hasContentDescription("Send")).assertIsEnabled()
        press("Close")
        waitFor(hasText("zeros · Working rows"))
        press(workspace.name)
        press("All chats")
        val draft = SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Unsent draft")
        waitFor(draft)
        compose.onNode(draft).performClick()
        waitFor(hasContentDescription("Close"))
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        val parts =
            prompts
                .single()
                .body
                .getValue("prompt")
                .jsonArray
        val transcript = parts.firstNotNullOf { it.jsonObject["resource"] }.jsonObject
        val text = Base64.getDecoder().decode(checkNotNull(transcript.text("blob"))).decodeToString()
        assertTrue("1,520 ms" in text)
        assertTrue(prompts.single().chat !== chat)
    }

    @Test
    fun aCommandCannotRunFromBehindTheModelMenu() {
        open()
        newChat()
        write("/cle")
        val command = hasText("/clear") and !hasSetTextAction()
        waitFor(command)
        val row = compose.onNode(command).assertIsDisplayed()
        val pick = row.fetchSemanticsNode().config[SemanticsActions.OnClick]
        press("Opus 5.6")
        row.assertDoesNotExist()
        compose.runOnIdle { checkNotNull(pick.action).invoke() }
        compose.onNodeWithText("Sonnet 5.6").assertIsDisplayed()
        compose.pressBack()
        field.assertTextContains("/cle")
        row.assertIsDisplayed()
        assertTrue(prompts.isEmpty())
    }

    @Test
    fun theFirstMessageCanReferToAFileFromTheSuggestionList() {
        open()
        newChat()
        write("Read @run-s")
        val file = hasText("run-stream.tsx") and !hasSetTextAction()
        waitFor(file)
        compose.onNode(file).assertIsDisplayed().performClick()
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        assertTrue("desktop/src/renderer/shared/ui/run-stream.tsx" in prompts.single().text)
    }

    @Test
    fun aSendFromBehindAMenuLeavesTheQuestionInPlace() {
        open()
        newChat()
        write("Wait for me")
        for (button in listOf("Opus 5.6", "Add photos or files")) {
            val send =
                compose
                    .onNode(
                        hasContentDescription("Send"),
                    ).fetchSemanticsNode()
                    .config[SemanticsActions.OnClick]
            press(button)
            compose.onNode(hasContentDescription("Send")).assertDoesNotExist()
            compose.runOnIdle { checkNotNull(send.action).invoke() }
            compose.pressBack()
            field.assertTextContains("Wait for me")
            assertTrue(prompts.isEmpty())
        }
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Wait for me", prompts.single().text)
    }

    @Test
    fun onlyCurrentWorkInThisWorkspaceIsShown() {
        open()
        newChat()
        val hint = hasText("works in the same files.", substring = true)
        compose.runOnIdle {
            app.cloud.status(
                app.cloud.viewOnly.chats
                    .first(),
                LiveState.Working,
            )
        }
        compose.onNode(hint).assertDoesNotExist()
        compose.runOnIdle { app.cloud.status(chat, LiveState.Working) }
        waitFor(hasText("“Working rows” works in the same files."))
        compose.runOnIdle { app.cloud.isOnline = false }
        waitUntilGone(hint)
        compose.runOnIdle { app.cloud.isOnline = true }
        waitFor(hint)
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        waitUntilGone(hint)
    }

    @Test
    fun backLeavesTheWordsAndRestoresTheirModelAfterRestart() {
        open()
        newChat()
        press("Opus 5.6")
        press("Sonnet 5.6")
        write("A separate question")
        compose.pressBack()
        field.assertIsNotFocused()
        compose.pressBack()
        waitFor(hasText("zeros · Working rows"))
        compose.mainClock.advanceTimeBy(2000)
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        press(workspace.name)
        press("All chats")
        press("A separate question")
        waitFor(hasText("Sonnet 5.6"))
        field.assertTextContains("A separate question")
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("claude-sonnet-5-6", prompts.single().body.text("model"))
    }

    @Test
    fun editingDoesNotStartTheWorkspace() {
        app.cloud.asleep.fields["wakesOnUseUntil"] = JsonPrimitive("2000-01-01T00:00:00Z")
        app.resetPhone()
        waitFor(hasText(app.cloud.asleep.name))
        open(app.cloud.asleep)
        newChat("More")
        write("Write the release note")
        compose.mainClock.advanceTimeBy(5000)
        assertFalse(app.cloud.requests.any { it.path.endsWith("/start") })
        assertTrue(prompts.isEmpty())
        press("Send")
        waitFor(hasText("Waiting for the workspace"))
        app.waitUntil { app.cloud.asleep.state == WorkspaceState.Starting }
        compose.runOnIdle { app.cloud.wake(app.cloud.asleep) }
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Write the release note", prompts.single().shown)
    }

    @Test
    fun bothMenusOmitNewChatForViewers() {
        val other = app.cloud.viewOnly
        other.chats += workspace.chats.last()
        workspace.chats = workspace.chats.dropLast(1)
        press(other.name)
        waitFor(hasText("View only"))
        checkMenus(other.name)
    }

    @Test
    fun bothMenusOmitNewChatAfterArchiving() {
        open()
        compose.runOnIdle {
            workspace.fields["archivedAt"] = JsonPrimitive("2026-01-01T00:00:00Z")
            app.cloud.change(workspace, WorkspaceState.Stopped)
        }
        waitFor(hasText("Archived"))
        checkMenus(workspace.name)
    }

    private fun checkMenus(name: String) {
        press(name)
        waitFor(hasText("All chats"))
        compose.onNodeWithText("New chat").assertDoesNotExist()
        compose.pressBack()
        press("More")
        waitFor(hasText("Workspace details"))
        compose.onNodeWithText("New chat").assertDoesNotExist()
    }

    @Test
    fun aSideChatWithoutWordsLeavesNothing() {
        open()
        val answer = hasText("Cycle:", substring = true) and !hasSetTextAction()
        waitFor(answer)
        compose.onNode(answer).performTouchInput { longClick() }
        press("Side chat from here")
        waitFor(hasText("Plan, ask, build…"))
        compose.onNode(hasContentDescription("Close")).assertIsDisplayed()
        press("Close")
        waitFor(answer)
        press(workspace.name)
        press("All chats")
        waitFor(hasText("Working rows"))
        compose.onNodeWithText("New chat").assertDoesNotExist()
        assertTrue(
            app.drafts.unsent.value
                .isEmpty(),
        )
    }

    @Test
    fun losingWriteAccessKeepsTheLatestAnswerAndItsButtons() {
        val last = SampleMessages.person("Check again", turn = "failed")
        val answer = "The checks passed."
        val middle = "Checking the result."
        val messages =
            listOf(
                SampleMessages.person("Run the checks", turn = "completed"),
                SampleMessages.agent("Started."),
                last,
                SampleMessages.agent(middle),
                SampleMessages.reading("checks.txt"),
                SampleMessages.agent(answer),
                SampleMessages.failure(last.id, "session-expired"),
            )
        val source = SampleChat(chat.id, chat.title, Instant.now(), messages)
        workspace.chats = listOf(source) + workspace.chats.drop(1)
        val revision = source.revision

        fun checkAnswer() {
            val latest = compose.onNodeWithText(answer)
            waitFor(hasText(answer))
            val bottom = latest.assertIsDisplayed().getUnclippedBoundsInRoot().bottom
            for (label in listOf("Copy", "Share")) {
                val button = compose.onNode(hasContentDescription(label)).assertIsDisplayed()
                assertTrue(button.getUnclippedBoundsInRoot().top >= bottom)
            }
            assertEquals(revision, source.revision)
        }

        open()
        waitFor(hasText("This chat can’t go on"))
        compose.onNodeWithText("New chat").assertIsEnabled()
        waitFor(hasText(middle))
        press("More")
        press("In-between messages")
        try {
            waitFor(hasText("Started."))
            waitUntilGone(hasText(middle))
            checkAnswer()
            compose.runOnIdle {
                workspace.canWrite = false
                app.cloud.change(workspace)
            }
            waitFor(hasText("View only"))
            compose.onNodeWithText("New chat").assertDoesNotExist()
            field.assertDoesNotExist()
            checkAnswer()

            app.resetPhone()
            press(workspace.name)
            waitFor(hasText("View only"))
            compose.onNodeWithText("New chat").assertDoesNotExist()
            checkAnswer()
            compose.onNodeWithText(middle).assertDoesNotExist()
        } finally {
            press("More")
            press("In-between messages")
        }
    }

    @Test
    fun anExpiredChatCarriesEarlierContextButNoNewerWords() {
        open()
        play("expired")
        waitFor(hasText("New chat"))
        compose.onNodeWithText("This chat can’t go on").assertIsDisplayed()
        waitFor(hasText("run the tests on both phones"))
        compose.onNode(hasContentDescription("Copy")).assertIsDisplayed()
        compose.onNode(hasContentDescription("Share")).assertIsDisplayed()
        press("New chat")
        waitFor(hasText("Plan, ask, build…"))
        compose.onNode(hasContentDescription("Close")).assertIsDisplayed()
        compose.runOnIdle { app.cloud.say(chat, SampleMessages.agent("Later reply")) }
        send("Pick this up")
        app.waitUntil { prompts.isNotEmpty() }
        val sent = prompts.single()
        assertTrue(sent.chat !== chat)
        assertEquals("Pick this up", sent.shown)
        assertTrue("1,520 ms" in sent.text)
        assertTrue("run the tests on both phones" in sent.text)
        assertFalse("Later reply" in sent.text)
    }

    @Test
    fun aPlanThatCouldNotBeQueuedStaysInTheNewField() {
        open()
        play("plan")
        press("More choices")
        app.sends.isFull = true
        press("Implement in new chat")
        waitFor(hasText("Implement the attached approved plan."))
        field.assertTextContains("Implement the attached approved plan.")
        assertTrue(prompts.isEmpty())
        assertEquals(
            "claude-opus-5-6",
            app.drafts.all.value.values
                .single {
                    it.words.text.startsWith("Implement")
                }.choice
                ?.model,
        )
    }

    @Test
    fun approvingWithANoteInTheMenuStaysInTheOriginalChat() {
        open()
        play("plan")
        waitFor(hasText("Plan ready for review"))
        write("Keep the timing")
        press("More choices")
        compose.onNodeWithText("Implement in new chat").assertIsDisplayed()
        compose.onNodeWithText("Approve with note").assertIsDisplayed().performClick()
        waitUntilGone(hasText("Plan ready for review"))
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Keep the timing", prompts.single().text)
        assertEquals(chat.id, prompts.single().chat.id)
    }

    @Test
    fun implementingSendsOnlyThePlanInFullAccess() {
        open()
        play("plan")
        press("More choices")
        press("Implement in new chat")
        app.waitUntil { prompts.isNotEmpty() }
        val sent = prompts.single()
        assertTrue(sent.chat !== chat)
        assertEquals("Implement the attached approved plan.", sent.shown)
        assertEquals("bypass", sent.body.text("permissionMode"))
        assertEquals("claude-opus-5-6", sent.body.text("model"))
        val parts = sent.body.getValue("prompt").jsonArray
        assertEquals(2, parts.size)
        val file =
            parts
                .last()
                .jsonObject
                .getValue("resource")
                .jsonObject
        val plan = Base64.getDecoder().decode(file.text("blob")).decodeToString()
        assertEquals(
            "# Make the loader faster\n\n1. Change the beat from 95 to 80 ms\n2. Run the tests\n3. Compare both phones",
            plan,
        )
        assertFalse("1,520 ms" in sent.body.toString())
    }
}
