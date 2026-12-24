package build.zeros.core.home

import build.zeros.core.WireJson
import build.zeros.core.live.LiveState
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class UnreadWorkspacesTest {
    private fun UnreadWorkspaces.hears(
        id: String,
        vararg states: LiveState,
        open: Boolean = false,
    ) = heard(id, states.withIndex().associate { (chat, state) -> "$chat" to state }, open)

    /** Null for an idle session. */
    private fun isUnreadAfter(vararg states: LiveState?): Boolean =
        "a" in states.fold(UnreadWorkspaces()) { all, state -> all.hears("a", *listOfNotNull(state).toTypedArray()) }

    @Test
    fun `only a finish that nobody saw is unread`() {
        assertTrue(isUnreadAfter(LiveState.Working, null))
        assertTrue(isUnreadAfter(LiveState.Working, LiveState.Waiting, null))
        assertTrue(isUnreadAfter(LiveState.Working, LiveState.Queued, null))
        assertTrue(isUnreadAfter(LiveState.Working, null, LiveState.Working, LiveState.Stopping, null))
        assertFalse(isUnreadAfter(LiveState.Working, LiveState.Stopping, null))
        assertFalse(isUnreadAfter(LiveState.Working, LiveState.Waiting))
        assertFalse(isUnreadAfter(LiveState.Working, LiveState.Queued))
        assertFalse(isUnreadAfter(LiveState.Queued, null))
        assertFalse(isUnreadAfter(null))
    }

    @Test
    fun `opening a workspace reads it, and nothing in an open one becomes unread`() {
        val finished = UnreadWorkspaces().hears("a", LiveState.Working).hears("a")
        assertFalse("a" in finished.read("a"))
        assertFalse("a" in UnreadWorkspaces().hears("a", LiveState.Working).hears("a", open = true))
    }

    @Test
    fun `one agent's finish stays while another works on`() {
        val one = UnreadWorkspaces().heard("a", mapOf("1" to LiveState.Working, "2" to LiveState.Working), false)
        val two = one.heard("a", mapOf("2" to LiveState.Working), false)
        assertTrue("a" in two)
        assertTrue("a" in two.heard("a", mapOf("2" to LiveState.Stopping), false))
    }

    @Test
    fun `what an earlier start saved joins what this one heard`() {
        val saved =
            listOf("ended", "goesOn", "open", "earlier")
                .fold(UnreadWorkspaces()) { all, id -> all.hears(id, LiveState.Working) }
                .hears("earlier")
        val copy = WireJson.decodeFromString<UnreadWorkspaces>(WireJson.encodeToString(saved))
        assertEquals(saved, copy)

        val now = UnreadWorkspaces().hears("now", LiveState.Working).hears("now")
        val heard =
            mapOf(
                "ended" to emptyMap(),
                "goesOn" to mapOf("0" to LiveState.Working),
                "open" to emptyMap(),
                "now" to emptyMap(),
            )
        val all = now.after(copy, heard, openId = "open")
        assertEquals(
            listOf("ended", "earlier", "now"),
            listOf("ended", "earlier", "now", "goesOn", "open").filter { it in all },
        )
    }

    @Test
    fun `the most recent ones are kept`() {
        val all =
            (0..UnreadWorkspaces.MAX).fold(UnreadWorkspaces()) { all, id ->
                all.hears("$id", LiveState.Working).hears("$id")
            }
        assertFalse("0" in all)
        assertTrue("1" in all && "${UnreadWorkspaces.MAX}" in all)
    }
}
