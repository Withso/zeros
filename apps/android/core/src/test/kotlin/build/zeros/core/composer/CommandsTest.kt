package build.zeros.core.composer

import build.zeros.core.WireJson
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CommandsTest {
    private fun command(
        name: String,
        description: String = "",
    ) = SlashCommand(name, description)

    private fun skill(
        name: String,
        description: String = "",
    ) = SlashCommand(name, description, SlashCommand.Kind.Skill)

    private fun names(
        agent: String,
        vararg found: SlashCommand,
    ) = slashCommands(agent, emptyList(), found.asList()).map { it.name }

    @Test
    fun `skills from different repositories keep their own file even when the agent gives only the id`() {
        val files =
            listOf("android", "ios").map {
                SlashCommand("parity", "steps for $it", SlashCommand.Kind.Skill, "$it:Parity", "$it/SKILL.md")
            }
        for (agent in listOf("claude", "codex")) {
            val rows = slashCommands(agent, files, listOf(skill("parity"))).matching("par")
            assertEquals(files, rows)
            assertEquals(listOf("android:Parity", "ios:Parity"), rows.map { it.row(agent, "par").title.text })
            val ios = skill("ios:Parity", "new steps")
            assertEquals(
                listOf(files[0], files[1].copy(description = "new steps")),
                slashCommands(agent, files, listOf(ios)).matching("par"),
            )
        }
    }

    @Test
    fun `every agent has a list before it runs`() {
        assertEquals(listOf("compact", "mcp", "model", "review", "visualize"), names("codex"))
        assertTrue("context" in names("claude"))
        assertTrue("ask" in names("cursor"))
        assertEquals(emptyList(), names(""))
    }

    @Test
    fun `the lists are the ones of the Mac without what the phone leaves out`() {
        val source = SharedRules.read("builtin-commands.ts")
        val leftOut =
            mapOf(
                "claude" to setOf("agents", "memory", "add-dir", "restart"),
                "codex" to setOf("goal"),
                "cursor" to setOf("compact"),
            )

        for ((agent, missing) in leftOut) {
            val list = source.substringAfter("  $agent: [").substringBefore("\n  ],")
            val mac = Regex("name: \"([^\"]+)\"").findAll(list).map { it.groupValues[1] }.toSet()
            assertEquals(mac - missing, names(agent).toSet() - "visualize", agent)
        }
    }

    @Test
    fun `what needs the Mac or can't work in Cloud is left out`() {
        val claude =
            names(
                "claude",
                command("agents"),
                command("mcp"),
                command("add-dir"),
                command("fast"),
                command("restart"),
                command("lint"),
            )

        assertTrue("lint" in claude)
        listOf("agents", "mcp", "memory", "add-dir", "fast", "restart").forEach { assertFalse(it in claude, it) }
        assertFalse("goal" in names("codex", command("goal")))
        assertFalse("compact" in names("cursor"))
        // A skill of that name is somebody's own.
        assertTrue("memory" in names("claude", skill("memory")))
        assertTrue("restart" in names("claude", skill("restart")))
    }

    @Test
    fun `what a running agent names wins over the files, which only say where a skill is`() {
        val file =
            SlashCommand(
                "zeros-ui",
                "Old words",
                SlashCommand.Kind.Skill,
                "Zeros UI",
                ".claude/skills/zeros-ui/SKILL.md",
            )
        val listed =
            slashCommands(
                "claude",
                listOf(file),
                listOf(skill("zeros-ui", "New words"), command("review", "By Claude")),
            )

        assertEquals(file.copy(description = "New words"), listed.single { it.name == "zeros-ui" })
        assertEquals("By Claude", listed.single { it.name == "review" }.description)
    }

    @Test
    fun `a command that the app does itself keeps the words of the app`() {
        val listed = slashCommands("claude", emptyList(), listOf(command("compact", "Other words")))

        assertEquals("Make room in a long chat", listed.single { it.name == "compact" }.description)
    }

    @Test
    fun `Codex can have a command and a skill of one name`() {
        val listed = slashCommands("codex", listOf(skill("deploy")), listOf(command("deploy"), skill("review")))

        assertEquals(listOf(command("deploy"), skill("deploy")), listed.filter { it.name == "deploy" })
        assertEquals(listOf(skill("review")), listed.filter { it.name == "review" })
    }

    @Test
    fun `the earlier the letters stand in the name the better it fits`() {
        val commands = listOf("pr-comments", "review", "security-review").map(::command)

        assertEquals(listOf("review", "security-review"), commands.matching("REV").map { it.name })
        assertEquals(commands, commands.matching(""))
    }

    @Test
    fun `a message that is only such a command is not sent`() {
        fun act(
            text: String,
            agent: String = "claude",
            tiles: List<Tile> = emptyList(),
        ) = Draft(Words(text), tiles).act(agent)

        assertEquals(CommandAct.Compact, act(" /compact\n"))
        assertEquals(CommandAct.Compact, act("/compact", "codex"))
        assertEquals(CommandAct.Clear, act("/clear"))
        assertEquals(CommandAct.Plan, act("/plan", "cursor"))
        assertNull(act("/compact", "cursor"))
        assertNull(act("/compact keep the plan"))
        assertNull(act("compact"))
        assertNull(act("/review"))
        assertNull(act("/compact", tiles = listOf(Tile("a", TileContent.PastedText("x", "Pasted text.txt")))))
        assertEquals(
            CommandAct.Clear,
            Draft(Words("\uE000 ", mapOf('\uE000' to Pill.Command("clear")))).act("claude"),
        )
        assertNull(Draft(Words("\uE000", mapOf('\uE000' to Pill.Skill("clear", "clear", null)))).act("claude"))
    }

    @Test
    fun `a running agent names its commands over the live connection`() {
        fun found(update: String) =
            commandsFound(
                WireJson
                    .parseToJsonElement(
                        """{"type":"AGENT_SESSION_UPDATE","agentId":"claude","executionId":"e","chatId":"c",
                            "notification":{"sessionId":"s","update":$update}}""",
                    ).jsonObject,
            )

        assertEquals(
            listOf(command("lint", "Look for slips"), skill("zeros-ui", "Zeros design system"), command("new")),
            found(
                """{"sessionUpdate":"available_commands_update","availableCommands":[
                    {"name":"lint","description":"Look for slips","kind":"command","input":{"hint":"file"}},
                    {"name":"zeros-ui","description":"Zeros design system","kind":"skill"},
                    {"name":"new"}]}""",
            ),
        )
        assertNull(found("""{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hi"}}"""))
        assertNull(found("""{"sessionUpdate":"available_commands_update","availableCommands":"none"}"""))
    }
}
