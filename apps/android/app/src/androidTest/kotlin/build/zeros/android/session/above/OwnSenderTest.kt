package build.zeros.android.session.above

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.pressBack
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CompletableDeferred
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class OwnSenderTest : AboveFlow() {
    private val route = "POST /v1/cloud-v2/workspaces/{id}/history"

    private fun openWithReceipts() {
        val reply = app.cloud.routes.getValue(route)
        val answered = CompletableDeferred<Unit>()
        app.cloud.routes[route] = { request ->
            reply(request).also {
                if (request.body.text("op") == "messages.senders") answered.complete(Unit)
            }
        }
        open()
        app.waitUntil { answered.isCompleted }
        app.cloud.routes[route] = reply
        compose.onNodeWithText("Unknown sender").assertDoesNotExist()
    }

    @Test
    fun ownMessageRemainsEditableWhenTheLookupFailsAndTheTurnEnds() {
        openWithReceipts()
        val reply = app.cloud.routes.getValue(route)
        val refused = CompletableDeferred<Unit>()
        app.cloud.routes[route] = { request ->
            if (request.body.text("op") == "messages.senders") {
                refused.complete(Unit)
                throw SampleRefusal(503, "unavailable")
            }
            reply(request)
        }
        send("My question")
        app.closeKeyboard()
        app.waitUntil { refused.isCompleted && chat.state == LiveState.Working }
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        waitUntilGone(hasContentDescription("Stop the agent"))
        press("More")
        compose.onNodeWithText("Your messages").performScrollTo().performClick()
        waitFor(hasText("Couldn’t load earlier ones"))
        compose.onNodeWithText("My question").assertIsDisplayed()
        compose.pressBack()
        compose.onNodeWithText("My question").performTouchInput { longClick() }
        waitFor(hasText("Copy"))
        compose.onNodeWithText("Unknown sender").assertDoesNotExist()
        press("Edit and send again")
        waitFor(hasText("Editing your message"))
    }

    @Test
    fun localMessageKeepsItsAuthor() {
        openWithReceipts()
        val reply = app.cloud.routes.getValue(route)
        val hold = CompletableDeferred<Unit>()
        val requested = CompletableDeferred<Unit>()
        app.cloud.routes[route] = { request ->
            val mine = prompts.singleOrNull()?.id
            if (request.body.text("op") == "messages.senders" && mine != null && mine in request.body.toString()) {
                requested.complete(Unit)
                hold.await()
            }
            reply(request)
        }
        try {
            send("From this phone")
            app.closeKeyboard()
            app.waitUntil { requested.isCompleted }
            waitFor(hasText("From this phone") and !hasSetTextAction())
            compose.mainClock.advanceTimeBy(1000)
            compose.onNodeWithText("From this phone").assertIsDisplayed()
            compose.onNodeWithText("Unknown sender").assertDoesNotExist()
            press("More")
            compose.onNodeWithText("Your messages").performScrollTo().performClick()
            waitFor(hasText("From this phone"))
            compose.onNodeWithText("From this phone").assertIsDisplayed()
        } finally {
            compose.runOnUiThread { hold.complete(Unit) }
        }
    }
}
