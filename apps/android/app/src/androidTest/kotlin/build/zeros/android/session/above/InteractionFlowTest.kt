package build.zeros.android.session.above

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.text
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class InteractionFlowTest : AboveFlow() {
    private fun frame(json: String) {
        app.waitUntil { app.cloud.isConnected(workspace) }
        compose.runOnIdle { app.cloud.ask(chat, WireJson.parseToJsonElement(json).jsonObject) }
    }

    private fun ask(
        id: String,
        command: String = "pnpm test",
    ) = frame(
        """
        {"type":"AGENT_PERMISSION_REQUEST","permissionId":"$id","request":{
        "sessionId":"session","executionId":"session","nativeRequestId":"$id",
        "toolCall":{"toolCallId":"$id","title":"Bash","kind":"other","status":"pending",
        "rawInput":{"command":"$command","description":"Run the tests"}},
        "options":[{"optionId":"allow_once","kind":"allow_once","name":"Allow once"},
        {"optionId":"allow_always","kind":"allow_always","name":"Allow for this chat"},
        {"optionId":"allow_project","kind":"allow_always_project","name":"Allow for this project"},
        {"optionId":"reject_once","kind":"reject_once","name":"Deny"}]}}
        """,
    )

    @Test
    fun aRequestNamesItsWriterEvenWithoutAnEarlierTurnFrame() {
        open()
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
        open()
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
        open()
        waitFor(hasText("Plan approved"))
        compose.onNodeWithText("Plan approved").assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "session-061-approved")
    }

    @Test
    fun onlyTheCommandAllowedForThisChatGoesAgain() {
        open()
        ask("first")
        press("More choices")
        compose.onNodeWithText("Allow for this chat").assertIsDisplayed()
        compose.onNodeWithText("Allow for this project").assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "session-053")
        press("Allow for this chat")
        press("Allow")
        waitUntilGone(hasText("Allow once"))
        ask("second")
        app.waitUntil { app.cloud.frames.any { it.text("permissionId") == "second" } }
        ask("different", "pnpm lint")
        waitFor(hasText("Allow once"))
        assertTrue(app.cloud.frames.none { it.text("permissionId") == "different" })
    }

    @Test
    fun anotherWritersTurnShowsNoAnswerButtons() {
        open()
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
        open()
        press("Reject")
        waitUntilGone(hasText("Plan ready for review"))
        compose.onNodeWithText("Plan rejected").assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "session-061")
    }
}
