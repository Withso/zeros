package build.zeros.android.session.above

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.text
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
import build.zeros.core.home.AccountPlace
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class InteractionFlowTest : AboveFlow() {
    private fun openShared() {
        workspace.canWrite = true
        app.cloud.change(workspace)
        open()
    }

    private fun frame(json: String) {
        app.waitUntil { app.cloud.isConnected(workspace) }
        compose.runOnIdle { app.cloud.ask(chat, WireJson.parseToJsonElement(json).jsonObject) }
    }

    private fun ask(
        id: String,
        command: String = "pnpm test",
        actor: String? = null,
    ) = frame(
        """
        {"type":"AGENT_PERMISSION_REQUEST","actingUserId":${actor?.let { "\"$it\"" }},"permissionId":"$id","request":{
        "sessionId":"session","executionId":"session","nativeRequestId":"$id",
        "toolCall":{"toolCallId":"$id","title":"Bash","kind":"other","status":"pending",
        "rawInput":{"command":"$command","description":"Run the tests"}},
        "options":[{"optionId":"allow_once","kind":"allow_once","name":"Allow once"},
        {"optionId":"allow_always","kind":"allow_always","name":"Allow for this chat"},
        {"optionId":"allow_project","kind":"allow_always_project","name":"Allow for this project"},
        {"optionId":"reject_once","kind":"reject_once","name":"Deny"}]}}
        """,
    )

    private fun owner(actor: String) =
        frame(
            """
        {"type":"AGENT_SESSION_UPDATE","executionId":"session","notification":{
        "sessionId":"session","update":{"sessionUpdate":"turn_state","turnId":"request",
        "state":"running","startedAt":1,"actingUserId":"$actor"}}}
        """,
        )

    @Test
    fun anUnknownOwnerCannotGrantAChatRule() {
        // A legacy workspace still offers its ordinary manual project permission.
        open()
        ask("unknown")
        press("More choices")
        compose.onNodeWithText("Allow for this project").assertIsDisplayed()
        compose.onNodeWithText("Allow for this chat").assertDoesNotExist()
    }

    @Test
    fun aSharedPermissionWaitsForTheActorBeforeOfferingAnyAction() {
        openShared()
        ask("unknown")
        waitFor(hasText("pnpm test", substring = true))
        compose.onNodeWithText("Allow once").assertDoesNotExist()
        compose.onNodeWithText("Deny").assertDoesNotExist()
        assertTrue(app.cloud.frames.none { it.text("permissionId") == "unknown" })
        owner(SampleAccount.ID)
        press("More choices")
        compose.onNodeWithText("Allow for this project").assertIsDisplayed()
        compose.onNodeWithText("Allow for this chat").assertIsDisplayed()
    }

    @Test
    fun aFinishedPlanBelongsToItsWriterAndLeavesTheMessageFieldFree() {
        val plan =
            SampleMessage("plan", "text") { at ->
                WireJson
                    .parseToJsonElement(
                        """
                {"id":"plan","kind":"text","role":"agent","codexPlanReady":true,"createdAt":$at,
                "text":"# Keep the existing rows"}
                """,
                    ).jsonObject
            }
        chat.senders["theirs"] = "other"
        app.cloud.say(chat, SampleMessages.person("Plan this", "theirs", "completed"), plan)
        openShared()
        waitFor(hasText("Plan ready for review"))
        compose.mainClock.advanceTimeBy(650)
        compose.onNodeWithText("Approve").assertDoesNotExist()
        compose.onNodeWithText("Reject").assertDoesNotExist()
        compose.onNodeWithText("Keep the existing rows", substring = true).assertIsDisplayed()
        field.assertIsDisplayed()
        send("A separate message")
        app.waitUntil { prompts.isNotEmpty() }
        assertTrue(prompts.single().text == "A separate message")
    }

    private fun allowForChat() {
        ask("first", actor = SampleAccount.ID)
        press("More choices")
        press("Allow for this chat")
        press("Allow")
        waitUntilGone(hasText("Allow once"))
    }

    @Test
    fun aRememberedAnswerWaitsForTheOwnerAndNeverAnswersAnotherWriter() {
        openShared()
        allowForChat()
        ask("replay")
        compose.waitForIdle()
        compose.onNodeWithText("pnpm test", substring = true).assertIsDisplayed()
        owner("other")
        compose.waitForIdle()
        compose.onNodeWithText("Allow once").assertDoesNotExist()
        assertTrue(app.cloud.frames.none { it.text("permissionId") == "replay" })
    }

    @Test
    fun aWinningSettlementSufficesWhenTheReceiptIsLost() {
        openShared()
        owner(SampleAccount.ID)
        app.cloud.loseNextApprovalReceipt = true
        allowForChat()
        ask("again", actor = SampleAccount.ID)
        app.waitUntil { app.cloud.frames.any { it.text("permissionId") == "again" } }
        assertTrue(app.cloud.frames.count { it.text("permissionId") == "again" } == 1)
    }

    @Test
    fun aRedactedCommandCannotBeRemembered() {
        openShared()
        owner(SampleAccount.ID)
        ask("masked", "echo [redacted]")
        press("More choices")
        compose.onNodeWithText("Allow for this project").assertIsDisplayed()
        compose.onNodeWithText("Allow for this chat").assertDoesNotExist()
    }

    @Test
    fun aRemoteDecisionFoldsACodexTextPlan() {
        val plan =
            SampleMessage(
                "plan",
                "text",
                permission = WireJson.parseToJsonElement("""{"state":"allowed"}""").jsonObject,
                result = WireJson.parseToJsonElement("""{"reason":"answered","replyId":"reply"}""").jsonObject,
            ) { at ->
                WireJson
                    .parseToJsonElement(
                        """
                {"id":"plan","kind":"text","role":"agent","codexPlanReady":true,"createdAt":$at,
                "text":"# Keep the existing rows"}
                """,
                    ).jsonObject
            }
        app.cloud.say(chat, SampleMessages.person("Plan this"), plan, SampleMessages.person("Go ahead", "reply"))
        openShared()
        waitFor(hasText("Go ahead"))
        compose.onNodeWithText("Plan approved").assertIsDisplayed()
        compose.onNodeWithText("Plan ready for review").assertDoesNotExist()
        Screenshots.save(compose.pictureWithDialogs(), "session-061-remote")
    }

    @Test
    fun aParkedPlanHasNoDecisionButtonsDuringAnotherWritersTurn() {
        val plan =
            SampleMessage("parked", "tool") { at ->
                WireJson
                    .parseToJsonElement(
                        """
                {"id":"parked","kind":"tool","toolKind":"switch_mode","toolCallId":"review",
                "status":"pending","title":"ExitPlanMode","createdAt":$at,
                "rawInput":{"plan":"# Keep the rows"},"rawOutput":{"zerosPlanReview":"review"}}
                """,
                    ).jsonObject
            }
        app.cloud.say(chat, SampleMessages.person("Plan this"), plan)
        openShared()
        waitFor(hasText("Plan ready for review"))
        owner("other")
        compose.waitForIdle()
        compose.onNodeWithText("Plan ready for review").assertIsDisplayed()
        compose.onNodeWithText("Reject").assertDoesNotExist()
        compose.onNodeWithText("Approve").assertDoesNotExist()
    }

    @Test
    fun aDeclineElsewhereReturnsTheFirstAnswerToTheField() = declineElsewhere(edit = false)

    @Test
    fun aDeclineWhileEditingDoesNotReturnTheAnswerTwice() = declineElsewhere(edit = true)

    private fun secondPage() {
        openShared()
        owner(SampleAccount.ID)
        frame(
            """
            {"type":"AGENT_QUESTION_REQUEST","questionId":"parts","request":{
            "sessionId":"session","questionId":"parts","toolCallId":"parts","source":"native_dialog","blocking":true,
            "questions":[{"id":"first","prompt":"First part","options":[],"allowOther":true,"multiSelect":false},
            {"id":"second","prompt":"Second part","options":[],"allowOther":true,"multiSelect":false}]}}
            """,
        )
        waitFor(hasText("First part"))
        compose.mainClock.advanceTimeBy(650)
        send("Keep these words")
        waitFor(hasText("Second part"))
    }

    @Test
    fun anAnswerCannotMoveToThePreviousPageWhileASaveFinishes() {
        secondPage()
        val home = (app.home.place.value as AccountPlace.Inside).home
        val address = home.chats.open(workspace.id, chat.id).address
        val release = CompletableDeferred<Unit>()
        compose.runOnIdle {
            app.drafts.submit(address, app.drafts[address]) {
                release.await()
                false
            }
        }
        send("For the second part")
        field.assertTextContains("")
        app.closeKeyboard()
        press("Back")
        waitFor(hasText("First part"))
        compose.runOnIdle { release.complete(Unit) }
        compose.mainClock.advanceTimeBy(600)
        field.assertTextContains("For the second part")
        compose.onNodeWithText("Keep these words").assertIsDisplayed()
        assertTrue(app.cloud.frames.none { it.text("type") == "AGENT_QUESTION_RESPONSE" })
        assertTrue(prompts.isEmpty())
    }

    private fun declineElsewhere(edit: Boolean) {
        secondPage()
        if (edit) {
            compose.mainClock.advanceTimeBy(650)
            compose.onNodeWithText("Back").performClick()
            press("Keep these words")
            compose.waitForIdle()
            field.assertTextContains("Keep these words")
        }
        compose.runOnIdle { app.cloud.declineElsewhere(chat) }
        waitFor(hasText("Answered on another device"))
        compose.waitForIdle()
        field.assertTextContains("Keep these words")
        assertTrue(app.cloud.frames.none { it.text("type") == "AGENT_QUESTION_RESPONSE" })
        assertTrue(prompts.isEmpty())
        if (!edit) Screenshots.save(compose.pictureWithDialogs(), "session-065-words")
    }

    @Test
    fun aRequestNamesItsWriterEvenWithoutAnEarlierTurnFrame() {
        openShared()
        frame(
            """
            {"type":"AGENT_PERMISSION_REQUEST","agentId":"claude","actingUserId":"other","permissionId":"other",
            "request":{"sessionId":"session","executionId":"session","nativeRequestId":"other",
            "toolCall":{"toolCallId":"other","title":"Bash","kind":"other","status":"pending",
            "rawInput":{"command":"pnpm test"}},
            "options":[{"optionId":"allow_once","kind":"allow_once","name":"Allow once"},
            {"optionId":"reject_once","kind":"reject_once","name":"Deny"}]}}
            """,
        )
        waitFor(hasText("pnpm test", substring = true))
        compose.onNodeWithText("Allow once").assertDoesNotExist()
        compose.onNodeWithText("Deny").assertDoesNotExist()
        frame(
            """
            {"type":"AGENT_PERMISSION_SETTLED","permissionId":"other","sessionId":"session",
            "executionId":"session","result":{"reason":"answered","replyId":"elsewhere"}}
            """,
        )
        waitFor(hasText("Answered on another device"))
    }

    @Test
    fun aPermissionDecisionOutlivesTheToolsOutcome() {
        val plan =
            SampleMessage(
                "tool-review",
                "tool",
                permission = WireJson.parseToJsonElement("""{"state":"allowed"}""").jsonObject,
                result = WireJson.parseToJsonElement("""{"reason":"answered","replyId":"another"}""").jsonObject,
            ) { at ->
                WireJson
                    .parseToJsonElement(
                        """
                    {"kind":"tool","id":"tool-review","toolKind":"switch_mode","toolCallId":"review",
                    "status":"failed","title":"ExitPlanMode","createdAt":$at,"rawInput":{"plan":"# Keep rows"},
                    "rawOutput":{"error":"Later tool failure"}}
                    """,
                    ).jsonObject
            }
        app.cloud.say(chat, SampleMessages.person("Plan it"), plan)
        openShared()
        waitFor(hasText("Plan it"))
        compose.onNodeWithText("Plan approved").assertIsDisplayed()
    }

    @Test
    fun aDecisionFromAnotherDeviceFoldsOnePlan() {
        val plan =
            SampleMessage("tool-review", "tool") { at ->
                WireJson
                    .parseToJsonElement(
                        """
                {"kind":"tool","id":"tool-review","toolKind":"switch_mode","toolCallId":"review",
                "status":"completed","title":"ExitPlanMode","createdAt":$at,
                "rawInput":{"plan":"# Working rows and archived rows"},"rawOutput":{"message":"Approved"}}
                """,
                    ).jsonObject
            }
        app.cloud.say(chat, SampleMessages.person("Plan it"), plan)
        openShared()
        waitFor(hasText("Plan approved"))
        compose.onNodeWithText("Plan approved").assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "session-061-approved")
    }

    @Test
    fun onlyTheCommandAllowedForThisChatGoesAgain() {
        openShared()
        ask("first", actor = SampleAccount.ID)
        press("More choices")
        compose.onNodeWithText("Allow for this chat").assertIsDisplayed()
        compose.onNodeWithText("Allow for this project").assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "session-053")
        press("Allow for this chat")
        press("Allow")
        waitUntilGone(hasText("Allow once"))
        ask("second")
        owner(SampleAccount.ID)
        app.waitUntil { app.cloud.frames.any { it.text("permissionId") == "second" } }
        ask("different", "pnpm lint")
        waitFor(hasText("Allow once"))
        assertTrue(app.cloud.frames.none { it.text("permissionId") == "different" })
    }

    @Test
    fun anotherWritersTurnShowsNoAnswerButtons() {
        openShared()
        frame(
            """
            {"type":"AGENT_SESSION_UPDATE","executionId":"session","notification":{
            "sessionId":"session","update":{"sessionUpdate":"turn_state","turnId":"request",
            "state":"running","startedAt":1,"actingUserId":"other"}}}
            """,
        )
        ask("theirs")
        waitFor(hasText("pnpm test", substring = true))
        compose.onNodeWithText("Allow once").assertDoesNotExist()
        compose.onNodeWithText("Deny").assertDoesNotExist()
        frame(
            """
            {"type":"AGENT_SESSION_UPDATE","executionId":"session","notification":{
            "sessionId":"session","update":{"sessionUpdate":"tool_call_update","toolCallId":"theirs",
            "status":"completed","rawOutput":{"message":"Approved"}}}}
            """,
        )
        frame(
            """
            {"type":"AGENT_PERMISSION_SETTLED","permissionId":"theirs","sessionId":"session","executionId":"session"}
            """,
        )
        waitFor(hasText("Answered on another device"))
        Screenshots.save(compose.pictureWithDialogs(), "session-065")
    }

    @Test
    fun aBareRejectionOfACodexPlanFoldsIt() {
        val plan =
            SampleMessage("plan", "text") { at ->
                WireJson
                    .parseToJsonElement(
                        """
                {"id":"plan","kind":"text","role":"agent","codexPlanReady":true,"createdAt":$at,
                "text":"# Working rows use the run stream"}
                """,
                    ).jsonObject
            }
        app.cloud.say(chat, SampleMessages.person("Plan the change"), plan)
        openShared()
        press("Reject")
        waitUntilGone(hasText("Plan ready for review"))
        compose.onNodeWithText("Plan rejected").assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "session-061")
    }
}
