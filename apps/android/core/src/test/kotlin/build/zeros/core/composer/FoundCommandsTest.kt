package build.zeros.core.composer

import build.zeros.core.WireJson
import build.zeros.core.link.LinkFrame
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** What the running agents say they know, among everything else that a workspace says. */
class FoundCommandsTest {
    private fun frame(
        fields: String,
        type: String = "AGENT_SESSION_UPDATE",
    ) = LinkFrame(type, WireJson.parseToJsonElement(fields).jsonObject)

    private fun update(
        update: String,
        chat: String = "a",
        type: String = "AGENT_SESSION_UPDATE",
    ) = frame("""{"chatId":"$chat","notification":{"sessionId":"s","update":$update}}""", type)

    private fun known(vararg names: String): String {
        val commands = names.joinToString(",") { """{"name":"$it"}""" }
        return """{"sessionUpdate":"available_commands_update","availableCommands":[$commands]}"""
    }

    private val words = """{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hi"}}"""

    @Test
    fun `only the update of an agent that names commands does so`() {
        assertTrue(update(known("lint")).isCommands)
        assertTrue(update(known()).isCommands)
        assertFalse(update(words).isCommands)
        assertFalse(update(known("lint"), type = "AGENT_SESSION_LOADED").isCommands)
        assertFalse(update("null").isCommands)
        assertFalse(frame("""{"chatId":"a"}""").isCommands)
        assertFalse(frame("""{"chatId":"a","sessionUpdate":"available_commands_update"}""").isCommands)
    }

    @Test
    fun `a session hears of its own commands, each time of all of them`() =
        runTest {
            val frames =
                flowOf(
                    frame("""{"instanceId":"one"}""", type = "ENGINE_READY"),
                    update(known("lint", "deploy")),
                    update(known("theirs"), chat = "b"),
                    update(words),
                    frame("""{"notification":{"update":${known("nobody's")}}}"""),
                    update(known("review")),
                    update(known()),
                )
            assertEquals(
                listOf(listOf("lint", "deploy"), listOf("review"), emptyList()),
                frames.commands("a").toList().map { found -> found.map { it.name } },
            )
            assertEquals(listOf(listOf(SlashCommand("theirs", ""))), frames.commands("b").toList())
            assertEquals(emptyList(), frames.commands("c").toList())
        }

    @Test
    fun `a list that can't be read isn't an empty one`() =
        runTest {
            val broken = """{"sessionUpdate":"available_commands_update","availableCommands":"none"}"""
            val frames = flowOf(update(known("lint")), update(broken))
            assertEquals(1, frames.commands("a").toList().size)
        }
}
