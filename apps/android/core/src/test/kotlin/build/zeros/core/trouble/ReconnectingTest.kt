package build.zeros.core.trouble

import build.zeros.core.live.LiveState
import build.zeros.core.trouble.TroubledChat.Companion.START
import build.zeros.core.trouble.TroubledChat.Companion.at
import build.zeros.core.trouble.TroubledChat.Companion.chat
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class ReconnectingTest {
    private fun since(
        live: LiveState? = LiveState.Working,
        status: String = "running",
        build: TroubledChat.() -> Unit,
    ) = Reconnecting.of(chat { prompt("u7", status).answer("I'll look.").build() }.transcript, live)?.since

    @Test
    fun `it counts from the first try in a row`() {
        assertEquals(at(START + 2_000), since { retry() })
        assertEquals(at(START + 2_000), since { retry().retry().retry() })
        assertEquals(at(START + 4_000), since { retry().tool().retry() }, "it was back in between")
        val cursor = "Cursor lost its connection and is reconnecting."
        assertEquals(at(START + 2_000), since { warning("connection_lost", cursor) })
    }

    @Test
    fun `rows from before the code are known by their name`() {
        for (agent in listOf("claude", "cursor")) {
            val payload = """{"severity":"warning","recoverable":true,"message":"Connection lost — reconnecting…"}"""
            assertEquals(at(START + 2_000), since { row("notice-$agent-neterr-1", "error_notice", payload) })
        }
    }

    @Test
    fun `it is over as soon as anything newer arrives`() {
        assertNull(since { retry().answer("Going on.") })
        assertNull(since { retry().tool(status = "in_progress") })
        assertNull(since { retry().failure() })
        assertNull(since { retry().prompt("u8", status = null, steers = "u7") })
        assertNull(since { retry().row("x", "hologram", "{") }, "even if this version can't read it")
        assertNull(since { retry().prompt("u8", "running") }, "of an earlier turn")
    }

    @Test
    fun `rows of helpers and for the logs don't end it`() {
        val quiet = ""","display":"quiet""""
        val seen =
            since { retry().warning("hook", "Hook failed.", extra = quiet).answer(extra = ""","parentToolId":"t"""") }
        assertEquals(at(START + 2_000), seen)
    }

    @Test
    fun `only an agent that the server calls working reconnects`() {
        for (live in LiveState.entries - LiveState.Working + null) assertNull(since(live) { retry() }, "$live")
        assertNull(since(status = "completed") { retry() }, "the next message runs already")
        assertNull(since {})
        assertNull(since { warning("hook_failed", "The Stop hook failed.") })
        assertNull(since { retry().signIn("mcp-tool-call") })
        assertNull(Reconnecting.of(chat().transcript, LiveState.Working))
        assertNull(Reconnecting.of(chat { retry() }.transcript, LiveState.Working), "without a turn")
    }
}
