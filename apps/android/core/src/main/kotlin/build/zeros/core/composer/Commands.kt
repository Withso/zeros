package build.zeros.core.composer

/** What stands behind a slash. */
public data class SlashCommand(
    /** Without the slash. */
    val name: String,
    val description: String = "",
    val kind: Kind = Kind.Command,
    /** What stands on the pill of a skill. */
    val label: String = name,
    /** The file of a skill, from the top of the repository. Null when it lies elsewhere. */
    val path: String? = null,
) {
    public enum class Kind { Command, Skill }

    public val pill: Pill
        get() = if (kind == Kind.Skill) Pill.Skill(name, label, path) else Pill.Command(name)
}

/** What the app does itself instead of sending the words. */
public enum class CommandAct(
    internal val command: String,
    internal val agents: Set<String>,
) {
    /** Codex makes room only when it is asked this way, never when it reads the words. */
    Compact("compact", setOf(CLAUDE, CODEX)),

    /** A new chat takes the place of this one, which stays in the history. */
    Clear("clear", setOf(CLAUDE)),

    /** On, or off when it was on. */
    Plan("plan", setOf(CLAUDE, CODEX, CURSOR)),

    /** The highest effort. */
    Ultracode("ultracode", setOf(CLAUDE)),

    /** The menu of the agent and its models. */
    Model("model", setOf(CLAUDE, CODEX, CURSOR)),

    /** The sheet of the connected tools. */
    Tools("mcp", setOf(CODEX)),
    ;

    public companion object {
        internal fun of(
            agent: String,
            command: String,
        ): CommandAct? = entries.firstOrNull { it.command == command && agent in it.agents }
    }
}

/** What a message does that is only this command. Null when it has to be sent like any other. */
public fun Draft.act(agent: String): CommandAct? =
    words.written
        .trim()
        .takeIf { tiles.isEmpty() && it.startsWith('/') && words.text.none { mark -> words.pills[mark] is Pill.Skill } }
        ?.let { CommandAct.of(agent, it.drop(1)) }

internal const val CLAUDE = "claude"
internal const val CODEX = "codex"
internal const val CURSOR = "cursor"

/**
 * The commands and skills of an agent in the order of their names. [skills] are the files of the workspace and [found]
 * is what the running agent named itself, which wins over both the files and the list that is always there.
 */
internal fun slashCommands(
    agent: String,
    skills: List<SlashCommand>,
    found: List<SlashCommand>,
): List<SlashCommand> {
    val always = alwaysThere(agent)
    // File ids repeat across repositories. The worker gives each such skill a distinct full name.
    val byId = skills.groupBy { it.name }
    val byLabel = skills.associateBy { it.label }
    val live =
        found.mapNotNull { command ->
            if (command.kind != SlashCommand.Kind.Skill) return@mapNotNull command
            val files = byId[command.name].orEmpty()
            val file = byLabel[command.name] ?: files.singleOrNull()
            when {
                file != null -> file.copy(description = command.description.ifEmpty { file.description })
                files.isEmpty() -> command
                else -> null
            }
        }
    // Codex can have a command and a skill of one name.
    val key = { item: SlashCommand ->
        val id =
            if (item.kind == SlashCommand.Kind.Skill &&
                byId[item.name].orEmpty().size > 1
            ) {
                item.label
            } else {
                item.name
            }
        if (agent == CODEX) "${item.kind}:$id" else id
    }
    val named = (skills + live).filter { it.name.isNotEmpty() }
    val kept = if (agent == CODEX) always.filter { floor -> named.none { it.name == floor.name } } else always
    return (kept + named)
        .associateBy(key)
        .values
        .filterNot { it.kind == SlashCommand.Kind.Command && it.name in MAC_ONLY[agent].orEmpty() }
        .map { command ->
            when {
                command.kind == SlashCommand.Kind.Skill -> command
                CommandAct.of(agent, command.name) == null -> command
                else -> always.firstOrNull { it.name == command.name } ?: command
            }
        }.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER, SlashCommand::name).thenBy { it.kind })
}

internal val SlashCommand.title: String
    get() = if (kind == SlashCommand.Kind.Skill && ':' in label) label else name

/** At most this many rows, as on the Mac. */
private const val MOST_COMMANDS = 50

/** The best ones first: where the letters stand earliest in the name. */
internal fun List<SlashCommand>.matching(query: String): List<SlashCommand> {
    val asked = query.lowercase()
    return filter { asked in it.name.lowercase() || asked in it.title.lowercase() }
        .sortedBy {
            it.name
                .lowercase()
                .indexOf(asked)
                .takeIf { index -> index >= 0 }
                ?: it.title.lowercase().indexOf(asked)
        }.take(MOST_COMMANDS)
}

/** They open a terminal or a window of the Mac, or the workspace refuses them. */
private val MAC_ONLY =
    mapOf(
        CLAUDE to
            setOf(
                "mcp",
                "agents",
                "hooks",
                "memory",
                "permissions",
                "plugins",
                "config",
                "doctor",
                "login",
                "logout",
                "terminal-setup",
                "add-dir",
                "fast",
                "restart",
            ),
        CODEX to setOf("goal"),
        CURSOR to setOf("compact"),
    )

/** What an agent knows before it runs, so the list is never empty. */
private fun alwaysThere(agent: String): List<SlashCommand> {
    val commands =
        when (agent) {
            CLAUDE -> {
                listOf(
                    "init" to "Generate a CLAUDE.md with codebase documentation",
                    "compact" to "Make room in a long chat",
                    "clear" to "Start again in a new chat",
                    "review" to "Look at the change of this branch",
                    "pr-comments" to "Show comments from a GitHub pull request",
                    "model" to "Change the active model",
                    "context" to "What fills the model\u2019s memory",
                    "security-review" to "Review changes for vulnerabilities",
                    "help" to "Show available commands",
                )
            }

            CODEX -> {
                listOf(
                    "compact" to "Make room in a long chat",
                    "review" to "Look at the change of this branch",
                    "model" to "Change the active model",
                    "mcp" to "Show the connected tools",
                )
            }

            CURSOR -> {
                listOf(
                    "plan" to "Switch to Plan mode to design before coding",
                    "ask" to "Switch to Ask mode for read-only exploration",
                    "model" to "Change the active model",
                    "new-chat" to "Start a new chat session",
                    "resume" to "Resume a previous chat",
                    "compress" to "Summarize the conversation to free context",
                    "usage" to "View usage stats",
                    "help" to "Show help",
                )
            }

            else -> {
                return emptyList()
            }
        }
    return commands.map { (name, text) -> SlashCommand(name, text) } +
        SlashCommand("visualize", "Build interactive charts, diagrams and reports", SlashCommand.Kind.Skill)
}
