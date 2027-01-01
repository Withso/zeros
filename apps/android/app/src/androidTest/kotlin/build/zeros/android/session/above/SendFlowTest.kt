package build.zeros.android.session.above

import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleMessages.agent
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceState
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Words
import build.zeros.core.home.AccountPlace
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Sending, stopping and answering in a session, with the real core and a server in memory. */
@RunWith(AndroidJUnit4::class)
class SendFlowTest : AboveFlow() {
    init {
        app.cloud.routes["GET /v1/me"] = { SampleAccount.me(OTHER) }
    }

    @Test
    fun aMessageGoesOnce() {
        open()
        send("Use the same timing")
        app.waitUntil { chat.state == LiveState.Working }
        assertEquals(listOf("Use the same timing"), prompts.map { it.text })
        waitFor(hasText("Use the same timing") and !hasSetTextAction())
        waitFor(hasText("Send follow up"))
        waitFor(hasContentDescription("Stop the agent"))
    }

    @Test
    fun aMessageWaitsForTheAgentAndGoesWhenItIsDone() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        send("Second")
        waitFor(hasText("1 queued"))
        assertEquals(listOf("First"), prompts.map { it.text })
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        app.waitUntil { prompts.size == 2 }
        assertEquals("Second", prompts.last().text)
    }

    @Test
    fun theCopyOfAFileGoesWhenItsMessageIsDone() {
        open()
        val copy = compose.activity.noBackupFilesDir.resolve("accounts/sample/one/Screenshot.png")
        checkNotNull(copy.parentFile).mkdirs()
        copy.writeText("a picture")
        val picture = TileContent.File(copy.name, "image/png", copy.length(), copy.path)
        val ready = TileState.Ready(".context/local/attachments/one/Screenshot.png")
        val home = (app.home.place.value as AccountPlace.Inside).home
        val address = home.chats.open(workspace.id, chat.id).address
        compose.runOnIdle {
            app.drafts.change(
                address,
            ) { Draft(Words("Like this"), listOf(Tile("one", picture, ready))) }
        }
        press("Send")
        app.waitUntil { chat.state == LiveState.Working }
        // As long as nobody has begun, the message can come back into the field.
        assertTrue(copy.exists())
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        app.waitUntil { !copy.exists() }
    }

    @Test
    fun aMessageWakesTheWorkspaceAndWaitsForIt() {
        val asleep = app.cloud.asleep
        open(asleep)
        send("Good morning")
        app.closeKeyboard()
        waitFor(hasText("Waiting for the workspace"))
        compose.onNode(hasText("Good morning") and !hasSetTextAction()).assertIsDisplayed()
        app.waitUntil { asleep.state == WorkspaceState.Starting }
        compose.waitForIdle()
        compose.onNodeWithContentDescription("Stop the agent").assertDoesNotExist()
        compose.runOnIdle { app.cloud.wake(asleep) }
        waitUntilGone(hasText("Waiting for the workspace"))
        waitFor(hasText("Good morning") and !hasSetTextAction())
        assertEquals(1, prompts.size)
    }

    @Test
    fun theWordsSceneWritesBeforeItSavesTheAnswer() {
        open()
        val before = chat.revision
        play("words")
        waitFor(hasText("The loader is faster", substring = true))
        waitFor(hasContentDescription("Writing"))
        assertEquals(before + 1, chat.revision)
    }

    @Test
    fun stopEndsAnAnswerBeforeHistoryHasIt() {
        open()
        send("Begin")
        app.closeKeyboard()
        app.waitUntil { chat.state == LiveState.Working }
        compose.runOnIdle { app.cloud.stream(chat, agent("Half an answer")) }
        waitFor(hasText("Half an answer"))
        waitFor(hasContentDescription("Writing"))
        press("Stop the agent")
        app.waitUntil { chat.state == LiveState.Idle }
        waitUntilGone(hasContentDescription("Writing"))
        waitFor(hasText("Half an answer"))
    }

    @Test
    fun stopHoldsWhatWaits() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        send("Second")
        waitFor(hasText("1 queued"))
        press("Stop the agent")
        app.waitUntil { chat.state == LiveState.Idle }
        waitFor(hasText("Paused after Stop"))
        app.closeKeyboard()
        compose.mainClock.advanceTimeBy(600)
        Screenshots.save(compose.pictureWithDialogs(), "waiting-paused")
        compose.runOnIdle { app.fontScale = 2f }
        Screenshots.save(compose.pictureWithDialogs(), "waiting-paused-large")
        assertEquals(1, prompts.size)
        press("Resume")
        app.waitUntil { prompts.size == 2 }
        assertEquals("Second", prompts.last().text)
    }

    @Test
    fun aNewSessionBeginsWithItsFirstMessage() {
        open()
        val home = (app.home.place.value as AccountPlace.Inside).home
        val id = home.rooms.open(workspace.id).start()
        waitFor(hasText("Plan, ask, build…"))
        send("Try the new easing")
        app.waitUntil { prompts.size == 1 }
        assertEquals(id, prompts.single().body.text("chatId"))
        waitFor(hasText("Try the new easing") and !hasSetTextAction())
    }

    @Test
    fun aMessageOfTheSessionIsSaidInOtherWords() {
        open()
        val (old, new) = ASKED to "use it for the working rows, but keep the easing of iOS"
        compose.runOnIdle { app.cloud.stream(chat, agent("An answer to remove")) }
        waitFor(hasText("An answer to remove"))
        waitFor(hasText(old))
        compose.onNodeWithText(old).performTouchInput { longClick() }
        press("Edit and send again")
        waitFor(hasText("Editing your message"))
        field.assertTextContains(old)
        field.performTextReplacement(new)
        compose.mainClock.advanceTimeBy(600)
        Screenshots.save(
            compose
                .onAllNodes(isRoot())
                .onFirst()
                .captureToImage()
                .asAndroidBitmap(),
            "session-027-flow",
        )
        press("Send")
        waitFor(hasText(new) and !hasSetTextAction())
        waitUntilGone(hasText(old))
        waitUntilGone(hasText("An answer to remove"))
        app.waitUntil { prompts.size == 1 }
        assertEquals(new, prompts.single().text)
        waitUntilGone(hasText("Editing your message"))
        val gone = app.cloud.frames.filter { it.text("op") == "messages.truncateFrom" }
        assertEquals(1, gone.size)
        // What was said before stays.
        waitFor(hasText("Beat", substring = true))
        field.assertTextContains("")
    }

    @Test
    fun anOptionAnswersAQuestion() {
        open()
        play("question")
        waitFor(hasText(QUESTION))
        press("Agent puzzle")
        press("Send answer")
        waitUntilGone(hasText("Send answer"))
        waitFor(hasText("Agent puzzle"))
        val answer = app.cloud.frames.last { it.text("type") == "AGENT_QUESTION_RESPONSE" }
        assertEquals(true, "o1" in "$answer")
        assertEquals(0, prompts.size)
    }

    @Test
    fun wordsInTheFieldAnswerAQuestion() {
        open()
        play("question")
        waitFor(hasText(QUESTION))
        compose.mainClock.advanceTimeBy(600)
        compose.onNodeWithText("Type something…").assertDoesNotExist()
        field.performClick()
        waitFor(hasText("Your answer"))
        send("The stream, but slower")
        waitFor(hasText("The stream, but slower") and !hasSetTextAction())
        waitUntilGone(hasText("Your answer"))
        val answer = app.cloud.frames.last { it.text("type") == "AGENT_QUESTION_RESPONSE" }
        assertEquals(true, "The stream, but slower" in "$answer")
        assertEquals(0, prompts.size)
    }

    @Test
    fun aHeldAnswerStaysAnAnswerWhenTheMenuCoversItsQuestion() = heldAnswer(false)

    @Test
    fun aHeldAnswerReturnsToTheDraftIfTheQuestionHasGone() = heldAnswer(true)

    @Test
    fun aHeldAnswerDoesNotIncludeALaterChoice() = heldAnswer(false, changeChoice = true)

    private fun heldAnswer(
        elsewhere: Boolean,
        changeChoice: Boolean = false,
    ) {
        open()
        play("question")
        waitFor(hasText(QUESTION))
        compose.mainClock.advanceTimeBy(600)
        compose.onNodeWithText("Type something…").assertDoesNotExist()
        field.performClick()
        waitFor(hasText("Your answer"))
        val home = (app.home.place.value as AccountPlace.Inside).home
        val address = home.chats.open(workspace.id, chat.id).address
        val desk = home.desk(workspace.id, chat.id)
        val release = CompletableDeferred<Unit>()
        val writing = CompletableDeferred<Unit>()
        compose.runOnIdle {
            app.drafts.submit(address, app.drafts[address]) {
                writing.complete(Unit)
                release.await()
                false
            }
        }
        app.waitUntil { writing.isCompleted }
        val words = "Use the slower motion"
        send(words)
        field.assertTextContains("")
        app.closeKeyboard()
        if (changeChoice) {
            if (compose.onAllNodes(hasText("Agent puzzle")).fetchSemanticsNodes().isEmpty()) press(QUESTION)
            waitFor(hasText("Agent puzzle"))
            press("Agent puzzle")
        } else {
            press("More")
            waitFor(hasText("Close chat"))
        }
        if (elsewhere) {
            compose.runOnIdle { app.cloud.answerElsewhere(chat) }
            app.waitUntil {
                desk.state.value.asks.waiting
                    .isEmpty()
            }
        }
        compose.runOnIdle { release.complete(Unit) }
        compose.mainClock.advanceTimeBy(1000)
        val answers = app.cloud.frames.filter { it.text("type") == "AGENT_QUESTION_RESPONSE" }
        assertTrue(prompts.isEmpty())
        assertTrue(
            desk.sender.state.value.rows
                .isEmpty(),
        )
        if (elsewhere || changeChoice) {
            assertTrue(answers.isEmpty())
            assertEquals(words, app.drafts[address].words.text)
        } else {
            assertTrue(words in answers.single().toString())
            assertEquals("", app.drafts[address].words.text)
        }
    }

    @Test
    fun aPictureAnswersAQuestion() {
        open()
        play("question")
        waitFor(hasText(QUESTION))
        val place = ".context/local/attachments/one/Screenshot.png"
        val picture = TileContent.File("Screenshot.png", "image/png", 1_000, place = "")
        val draft = Draft(Words("Like this"), listOf(Tile("one", picture, TileState.Ready(place))))
        val home = (app.home.place.value as AccountPlace.Inside).home
        val address = home.chats.open(workspace.id, chat.id).address
        compose.runOnIdle { app.drafts.change(address) { draft } }
        press("Send")
        waitFor(hasText("Like this", substring = true) and !hasSetTextAction())
        waitFor(hasText("Send follow up"))
        val answer = app.cloud.frames.last { it.text("type") == "AGENT_QUESTION_RESPONSE" }
        assertEquals(true, "Like this" in "$answer" && place in "$answer")
        assertEquals(0, prompts.size)
    }

    @Test
    fun aMessageCarryingAQuoteStaysAMessageBesideAQuestion() {
        open()
        play("question")
        waitFor(hasText(QUESTION))
        compose.mainClock.advanceTimeBy(600)
        val home = (app.home.place.value as AccountPlace.Inside).home
        val address = home.chats.open(workspace.id, chat.id).address
        val quote = Tile("quote", TileContent.Quote("answer", "Check this"), TileState.Ready())
        compose.runOnIdle { app.drafts.change(address) { Draft(Words("Later"), listOf(quote)) } }
        press("Send")
        val desk = home.desk(workspace.id, chat.id)
        app.waitUntil {
            desk.sender.state.value.rows
                .any { it.message.content.text == "Later" }
        }
        assertEquals(0, app.cloud.frames.count { it.text("type") == "AGENT_QUESTION_RESPONSE" })
        compose.onNodeWithText(QUESTION).assertIsDisplayed()
    }

    @Test
    fun aYesLetsTheCommandRun() {
        open()
        play("approval")
        waitFor(hasText("Do you want to run this command?"))
        press("Allow once")
        waitUntilGone(hasText("Do you want to run this command?"))
        val answer = app.cloud.frames.last { it.text("type") == "AGENT_PERMISSION_RESPONSE" }
        assertEquals(true, "allow_once" in "$answer")
    }

    @Test
    fun aPlanIsReadAloneAndApprovedWithANote() {
        open()
        play("plan")
        waitFor(hasText("Plan ready for review"))
        press("Open the plan")
        waitFor(hasText("Compare both phones", substring = true))
        press("Back")
        write("Leave the gallery out")
        press("Approve with note")
        waitUntilGone(hasText("Plan ready for review"))
        val answer = app.cloud.frames.last { it.text("type") == "AGENT_PERMISSION_RESPONSE" }
        assertEquals(true, "allow_once" in "$answer")
        app.waitUntil { prompts.size == 1 }
        assertEquals("Leave the gallery out", prompts.single().text)
        field.assertTextContains("")
    }

    @Test
    fun aPlanLeavesTheWordsOfAMessageThatIsChanged() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        send("Second")
        app.closeKeyboard()
        press("1 queued")
        press("More for this message")
        press("Edit")
        waitFor(hasSetTextAction() and hasText("Second"))
        play("plan")
        waitFor(hasText("Plan ready for review"))
        app.closeKeyboard()
        waitUntilGone(hasText("Approve with note"))
        press("Approve")
        waitUntilGone(hasText("Plan ready for review"))
        val answer = app.cloud.frames.last { it.text("type") == "AGENT_PERMISSION_RESPONSE" }
        assertEquals(false, "Second" in "$answer")
        field.assertTextContains("Second")
        assertEquals(listOf("First"), prompts.map { it.text })
    }

    /** The card has gone with the organization, so the words of an answer that nobody confirmed stand in the field. */
    @Test
    fun aNoteThatDidNotArriveIsThereAfterAnotherOrganization() {
        open()
        play("plan")
        waitFor(hasText("Plan ready for review"))
        app.cloud.answers["AGENT_PERMISSION_RESPONSE"] = {}
        write("Leave the gallery out")
        press("Approve with note")
        app.waitUntil { app.cloud.frames.any { it.text("type") == "AGENT_PERMISSION_RESPONSE" } }
        val home = (app.home.place.value as AccountPlace.Inside).home
        val address = home.chats.open(workspace.id, chat.id).address
        app.home.enter(OTHER)
        app.waitUntil { (app.home.place.value as? AccountPlace.Inside)?.home !== home }
        compose.waitForIdle()
        assertEquals("Leave the gallery out", app.drafts[address].words.text)
    }

    @Test
    fun aNoteSurvivesLosingTheRightToAnswer() = offlineAnswer("Approve with note", ours = false)

    @Test
    fun ourApprovalInHistorySendsTheNoteOnce() = offlineAnswer("Approve with note", ours = true)

    @Test
    fun anotherRejectionLeavesOurWordsInTheDraft() = offlineAnswer("Reject", ours = false)

    @Test
    fun ourRejectionInHistorySendsTheChangeOnce() = offlineAnswer("Reject", ours = true)

    @Test
    fun anotherAnswerLeavesOurWordsInTheDraft() = offlineAnswer("Send", ours = false)

    @Test
    fun ourWrittenAnswerInHistoryLeavesNoDraft() = offlineAnswer("Send", ours = true)

    private fun offlineAnswer(
        action: String,
        ours: Boolean,
    ) {
        workspace.fields["canExecute"] = JsonPrimitive(true)
        app.cloud.actingUserId = SampleAccount.ID
        app.cloud.change(workspace)
        open()
        val question = action == "Send"
        play(if (question) "question" else "plan")
        waitFor(hasText(if (question) QUESTION else "Plan ready for review"))
        val type = if (question) "AGENT_QUESTION_RESPONSE" else "AGENT_PERMISSION_RESPONSE"
        val reply = app.cloud.answers.getValue(type)
        var arrive: (() -> Unit)? = null
        app.cloud.answers[type] = { frame ->
            arrive = {
                when {
                    ours -> reply(frame)

                    question -> app.cloud.answerElsewhere(chat)

                    // Another phone can choose the very same option without ever seeing our note.
                    else -> reply(JsonObject(frame + ("id" to JsonPrimitive("elsewhere"))))
                }
            }
        }
        val words = "Leave the gallery out"
        write(words)
        press(action)
        app.waitUntil { arrive != null }
        compose.runOnIdle { app.cloud.isOnline = false }
        app.waitUntil { !app.cloud.isConnected(workspace) }
        compose.runOnIdle {
            checkNotNull(arrive).invoke()
            app.cloud.isOnline = true
        }
        app.waitUntil { app.cloud.isConnected(workspace) }
        compose.mainClock.advanceTimeBy(4_000)
        val home = (app.home.place.value as AccountPlace.Inside).home
        val address = home.chats.open(workspace.id, chat.id).address
        if (ours) {
            waitFor(hasText(words) and !hasSetTextAction())
            compose.onAllNodes(hasText(words)).assertCountEquals(1)
            assertEquals(if (question) emptyList() else listOf(words), prompts.map { it.text })
        } else {
            assertTrue(prompts.isEmpty())
            waitFor(hasText(words) and hasSetTextAction())
            field.assertTextContains(words)
        }
        app.home.enter(OTHER)
        app.waitUntil { (app.home.place.value as? AccountPlace.Inside)?.home !== home }
        compose.waitForIdle()
        assertEquals(if (ours) "" else words, app.drafts[address].words.text)
    }

    @Test
    fun aMessageSentAsAPlanComesIsNoAnswer() {
        open()
        write("Also fix the header")
        play("plan")
        waitFor(hasText("Plan ready for review"))
        compose.onNodeWithContentDescription("Send").performClick()
        compose.waitForIdle()
        val home = (app.home.place.value as AccountPlace.Inside).home
        val sender = home.desk(workspace.id, chat.id).sender
        app.waitUntil {
            sender.state.value.rows
                .any { it.message.content.text == "Also fix the header" }
        }
        compose.onNodeWithText("1 queued").assertDoesNotExist()
        compose.onNodeWithText("Plan ready for review").assertIsDisplayed()
        assertEquals(
            emptyList<String>(),
            app.cloud.frames
                .filter {
                    it.text("type") == "AGENT_PERMISSION_RESPONSE"
                }.map { "$it" },
        )
    }

    @Test
    fun aMessageThatWaitedForItsFileIsNoAnswer() {
        open()
        val write = app.cloud.operations.getValue("attachment.write")
        app.cloud.operations["attachment.write"] = { _, _ -> throw SampleRefusal(503, "BUSY") }
        val copy = compose.activity.noBackupFilesDir.resolve("accounts/sample/one/notes.md")
        checkNotNull(copy.parentFile).mkdirs()
        copy.writeText("What we said")
        val file = TileContent.File(copy.name, "text/markdown", copy.length(), copy.path)
        val home = (app.home.place.value as AccountPlace.Inside).home
        val address = home.chats.open(workspace.id, chat.id).address
        compose.runOnIdle { app.drafts.change(address) { Draft(Words("Read this"), listOf(Tile("one", file))) } }
        press("Send")
        play("question")
        waitFor(hasText(QUESTION))
        compose.mainClock.advanceTimeBy(1_000)
        app.cloud.operations["attachment.write"] = write
        val sender = home.desk(workspace.id, chat.id).sender
        app.waitUntil {
            sender.state.value.rows
                .any { it.message.content.text == "Read this" }
        }
        compose.onNodeWithText("1 queued").assertDoesNotExist()
        compose.onNodeWithText(QUESTION).assertIsDisplayed()
        assertEquals(0, app.cloud.frames.count { it.text("type") == "AGENT_QUESTION_RESPONSE" })
        field.assertTextContains("")
    }

    @Test
    fun aMessageThatWasNotSavedIsNoAnswerEither() {
        open()
        app.sends.isFull = true
        send("Also fix the header")
        waitFor(hasText("Phone is full, not saved"))
        play("question")
        waitFor(hasText(QUESTION))
        compose.mainClock.advanceTimeBy(1_000)
        app.sends.isFull = false
        compose.onNodeWithText("Phone is full, not saved").assertDoesNotExist()
        field.assertTextContains("Also fix the header")
        press("Send")
        waitFor(hasText(QUESTION))
        compose.mainClock.advanceTimeBy(600)
        field.assertTextContains("")
        compose.onNodeWithText(QUESTION).assertIsDisplayed()
        assertEquals(0, app.cloud.frames.count { it.text("type") == "AGENT_QUESTION_RESPONSE" })
        // The next words are an answer again.
        send("The stream")
        app.waitUntil { app.cloud.frames.any { it.text("type") == "AGENT_QUESTION_RESPONSE" } }
    }

    /** Only a keyboard takes the room of the message field, and no keyboard comes where there is a real one. */
    @Test
    fun aSecretLeavesTheMessageFieldThere() {
        open()
        val request =
            """{"sessionId":"s","questionId":"q","toolCallId":"q","source":"native_dialog","blocking":true,""" +
                """"questions":[{"id":"q0","prompt":"Key for the upload","options":[],"allowOther":true,""" +
                """"secret":true,"multiSelect":false}]}"""
        val frame = """{"type":"AGENT_QUESTION_REQUEST","questionId":"q","request":$request}"""
        compose.runOnIdle { app.cloud.ask(chat, WireJson.parseToJsonElement(frame).jsonObject) }
        waitFor(hasText("Enter a value…"))
        val both = compose.onAllNodes(hasSetTextAction())
        both.assertCountEquals(2)
        both[0].performClick().performTextInput("a made up secret")
        compose.waitForIdle()
        both.assertCountEquals(2)
    }

    private companion object {
        /** An organization of the same person. */
        const val OTHER = "44444444-4444-4444-8444-444444444444"
        const val QUESTION = "Which loader should a working row show?"
        const val ASKED = "use it for the working rows, and match the desktop easing"
    }
}
