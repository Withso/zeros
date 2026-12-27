package build.zeros.android.session.above

import androidx.compose.ui.test.hasText
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

/** What goes wrong in a session, and the way out that its card offers. */
@RunWith(AndroidJUnit4::class)
class TroubleFlowTest : AboveFlow() {
    @Test
    fun anAgentThatStoppedGoesOnWithOneTap() {
        open()
        play("stopped")
        waitFor(hasText("The agent stopped"))
        press("Try again")
        waitUntilGone(hasText("The agent stopped"))
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals(1, prompts.size)
    }

    @Test
    fun anotherModelTakesThePlaceOfOneThatIsGone() {
        open()
        play("model")
        waitFor(hasText("Opus 5.6 isn’t available"))
        press("Choose a model")
        press("Sonnet 5.6")
        app.waitUntil { prompts.isNotEmpty() }
        waitUntilGone(hasText("Opus 5.6 isn’t available"))
        assertEquals(1, prompts.size)
    }

    @Test
    fun aSessionThatIsLostLeadsToANewOne() {
        open()
        play("expired")
        press("New chat")
        waitFor(hasText("Plan, ask, build…"))
        assertEquals(0, prompts.size)
    }
}
