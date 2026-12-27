package build.zeros.android.session.above

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.util.Base64
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages.agent
import build.zeros.android.cloud.SampleMessages.person
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.session.workspace.pictureWithDialogs
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream

@RunWith(AndroidJUnit4::class)
class PeopleFlowTest : AboveFlow() {
    init {
        workspace.fields["createdByUserId"] = JsonPrimitive(SampleAccount.COLLEAGUE)
        workspace.fields["canExecute"] = JsonPrimitive(true)
    }

    private fun save(name: String) = Screenshots.save(compose.pictureWithDialogs(), "session-$name")

    private fun menu(name: String) {
        press("More")
        compose.onNodeWithText(name).performScrollTo().performClick()
        compose.waitForIdle()
    }

    private fun shared() {
        val other = person("Can you check the sign-in page?")
        val unknown = person("Without a receipt")
        app.cloud.senders[other.id] = SampleAccount.COLLEAGUE
        app.cloud.senders[unknown.id] = null
        app.cloud.say(chat, unknown, agent("Done"), other, agent("No changes needed."), person("Just the rows"))
        open()
        waitFor(hasText("Maya"))
    }

    @Test
    fun onlyMyMessagesAreInTheList() {
        shared()
        save("023-initial")
        menu("Your messages")
        waitFor(hasText("Just the rows"))
        save("144")
        compose.onNodeWithText("Just the rows").assertIsDisplayed()
        compose.onAllNodesWithText("Can you check the sign-in page?").assertCountEquals(0)
        compose.onAllNodesWithText("Without a receipt").assertCountEquals(0)
    }

    @Test
    fun theMakerCanDifferFromTheLogin() {
        open()
        menu("Workspace details")
        waitFor(hasText("Maya"))
        save("143")
        compose.onNodeWithText("Maya").assertIsDisplayed()
    }

    @Test
    fun theLoginCanDifferFromTheMaker() {
        workspace.fields["creatorUserId"] = JsonPrimitive(SampleAccount.COLLEAGUE)
        workspace.fields["following"] = JsonPrimitive(true)
        workspace.fields["createdByUserId"] = JsonPrimitive(SampleAccount.ID)
        app.cloud.change(workspace)
        app.cloud.routes["POST /v1/cloud-v2/workspaces/{id}/prompts"] = {
            throw SampleRefusal(
                409,
                "agent_login_required",
                "The Creator needs to connect claude",
                buildJsonObject {
                    put("agent", "claude")
                    put("loginRequiredFrom", "creator")
                },
            )
        }
        open()
        send("Run the parity tests again and fix what fails")
        waitFor(hasText("Maya has to connect Claude Code"))
        save("148")
        compose.onNodeWithText("Maya has to connect Claude Code").assertIsDisplayed()
    }

    @Test
    fun theMemberPhotoIsBesideTheMessage() {
        val bytes = ByteArrayOutputStream()
        val color = 0xffffd5a6.toInt()
        Bitmap.createBitmap(100, 100, Bitmap.Config.ARGB_8888).apply {
            eraseColor(0xffba6247.toInt())
            val canvas = Canvas(this)
            val paint = Paint(Paint.ANTI_ALIAS_FLAG)
            paint.color = color
            canvas.drawCircle(50f, 43f, 23f, paint)
            canvas.drawCircle(50f, 107f, 37f, paint)
            compress(Bitmap.CompressFormat.PNG, 100, bytes)
        }
        val url = "data:image/png;base64," + Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
        val members = SampleAccount.members.getValue("members").jsonArray
        app.cloud.routes["GET /v1/organizations/{id}/members"] = {
            val other = JsonObject(members.last().jsonObject + ("avatar_url" to JsonPrimitive(url)))
            buildJsonObject { put("members", JsonArray(listOf(members.first(), other))) }
        }
        shared()
        val name = compose.onNodeWithText("Maya").fetchSemanticsNode()
        val center = name.boundsInRoot.center
        val x = (name.boundsInRoot.right + 16 * name.layoutInfo.density.density).toInt()
        app.waitUntil { compose.pictureWithDialogs().getPixel(x, center.y.toInt()) == color }
        save("023")
    }

    @Test
    fun anAnswerByAnotherModelHasOneLine() {
        fun prompt(
            words: String,
            model: String,
        ): SampleMessage {
            val message = person(words, turn = "completed")
            return SampleMessage(message.id, message.kind) { time ->
                val row = message.payload(time)
                val summary = row.getValue("turnSummary").jsonObject
                val run = buildJsonObject { put("model", model) }
                JsonObject(row + ("turnSummary" to JsonObject(summary + ("run" to run))))
            }
        }
        app.cloud.say(
            chat,
            prompt("Check both", "claude-opus-5-6"),
            agent("Both pass."),
            prompt("Write the release note", "claude-sonnet-5-6"),
            agent("Working rows now match."),
            prompt("Keep it short", "claude-sonnet-5-6"),
            agent("Done."),
        )
        open()
        waitFor(hasText("Working rows now match."))
        save("044")
        compose.onAllNodesWithText("Switched to Sonnet 5.6").assertCountEquals(1)
    }

    @Test
    fun switchingPlanOnAndOffDoesNotChangeTheModel() {
        fun toggle(
            from: String,
            to: String,
        ) = SampleMessage("mode-$to", "mode_switch") { time ->
            buildJsonObject {
                put("id", "mode-$to")
                put("kind", "mode_switch")
                put("axis", "permission")
                put("from", from)
                put("to", to)
                put("source", "user")
                put("createdAt", time)
            }
        }
        app.cloud.say(
            chat,
            person("Just check"),
            toggle("full-access", "plan"),
            toggle("plan", "full-access"),
            agent("Done."),
        )
        open()
        waitFor(hasText("Just check"))
        compose.onAllNodesWithText("Switched to", substring = true).assertCountEquals(0)
    }

    @Test
    fun aFormerMemberHasNoNameOrPicture() {
        val other = person("One change")
        app.cloud.senders[other.id] = "former"
        app.cloud.say(chat, other)
        open()
        waitFor(hasText("Former member"))
        compose.onNodeWithText("Maya").assertDoesNotExist()
    }

    private fun savedPlan(owner: String) {
        val prompt = person("Plan the change", turn = "completed")
        val plan = agent("Check both screens first.")
        app.cloud.senders[prompt.id] = owner
        app.cloud.say(
            chat,
            prompt,
            SampleMessage(plan.id, plan.kind) { time ->
                JsonObject(plan.payload(time) + ("codexPlanReady" to JsonPrimitive(true)))
            },
        )
        open()
    }

    @Test
    fun mySavedPlanCanBeAnswered() {
        savedPlan(SampleAccount.ID)
        waitFor(hasText("Plan ready for review"))
        compose.onNodeWithText("Approve").assertIsDisplayed()
    }

    @Test
    fun anotherPersonsSavedPlanCannotBeAnswered() {
        savedPlan(SampleAccount.COLLEAGUE)
        waitFor(hasText("Maya"))
        compose.onNodeWithText("Approve").assertDoesNotExist()
    }

    @Test
    fun myTurnCanStillBeAnswered() {
        app.cloud.actingUserId = SampleAccount.ID
        open()
        play("approval")
        press("Allow once")
        waitUntilGone(hasText("Allow once"))
        assertEquals(1, app.cloud.frames.count { it.text("type") == "AGENT_PERMISSION_RESPONSE" })
    }

    @Test
    fun anotherPersonsTurnDoesNotOfferMeAnApproval() {
        app.cloud.actingUserId = SampleAccount.COLLEAGUE
        open()
        play("approval")
        compose.waitForIdle()
        compose.onNodeWithText("Allow once").assertDoesNotExist()
    }
}
