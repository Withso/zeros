package build.zeros.core.composer

import build.zeros.core.send.PromptSpeed
import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient
import kotlinx.serialization.json.JsonElement

/**
 * `GET /v1/cloud-v2/workspaces/{id}/agent-options`: what a message to this workspace may name. The server answers it
 * without waking the workspace. Ids stay text, so an agent or a mode of a newer server can be read.
 */
@Serializable
public data class AgentOptions(
    val workspaceId: String,
    val agents: List<Agent>,
    val permissionModes: List<PermissionMode>,
    val defaultPermissionMode: String,
) {
    @Serializable
    public data class Agent(
        val id: String,
        val name: String,
        val available: Boolean,
        val defaultModel: String?,
        val models: List<Model>,
        /** The server includes a reading only for the person paying for this agent. */
        val usage: JsonElement? = null,
        /** Server time minus the phone time at receipt, in milliseconds. */
        @Transient val serverOffset: Long = 0,
    ) {
        internal val plan by lazy { usage?.let { readPlan(it, id) } }
    }

    @Serializable
    public data class Model(
        val id: String,
        val label: String,
        /** From low to high. Empty when the model knows no effort. */
        val effortLevels: List<String>,
        val defaultEffort: String?,
        val supportsFast: Boolean? = null,
    )

    @Serializable
    public data class PermissionMode(
        val id: String,
        val label: String,
    )

    /** The agents this version of the app can send to. */
    val offered: List<Agent>
        get() = agents.filter { it.available && it.models.isNotEmpty() && it.id in KNOWN_AGENTS }

    /** The others of the organization. They are grey and say that they are not set up. */
    val notSetUp: List<Agent>
        get() = agents - offered.toSet()

    public fun agent(choice: AgentChoice): Agent? = agents.firstOrNull { it.id == choice.agent }

    public fun model(choice: AgentChoice): Model? = agent(choice)?.models?.firstOrNull { it.id == choice.model }

    /**
     * What comes closest to [preferred]. Each part stays while the workspace still offers it, else the default of the
     * agent or the model takes its place. [keeps] is the agent of a chat that has begun: the server refuses any other.
     * Null when no agent can take the message.
     */
    public fun choice(
        preferred: AgentChoice?,
        keeps: String? = null,
    ): AgentChoice? {
        val agents = offered.filter { keeps == null || it.id == keeps }
        val agent = agents.firstOrNull { it.id == preferred?.agent } ?: agents.firstOrNull() ?: return null
        val asked = preferred?.takeIf { it.agent == agent.id }
        val same = agent.models.firstOrNull { it.id == asked?.model }
        val model = same ?: agent.models.firstOrNull { it.id == agent.defaultModel } ?: agent.models.first()
        val effort = asked?.effort?.takeIf { same != null && it in same.effortLevels }
        return AgentChoice(
            agent = agent.id,
            model = model.id,
            speed = asked?.speed?.takeIf { model.supportsFast != false && same != null },
            effort = effort ?: model.defaultEffort?.takeIf { it in model.effortLevels },
            permissionMode =
                permissionModes.firstOrNull { it.id == preferred?.permissionMode }?.id ?: defaultPermissionMode,
        )
    }

    /** In Plan the agent reads and plans, and changes nothing. Without it a chat has the usual mode. */
    public fun withPlan(
        choice: AgentChoice,
        isOn: Boolean,
    ): AgentChoice = choice.copy(permissionMode = if (isOn) AgentChoice.PLAN else defaultPermissionMode)

    /** What a command changes about the next message. Null when it is about something else, or not offered here. */
    public fun after(
        act: CommandAct,
        choice: AgentChoice,
    ): AgentChoice? =
        when (act) {
            CommandAct.Plan -> {
                withPlan(choice, !choice.isPlan).takeIf { permissionModes.any { mode -> mode.id == AgentChoice.PLAN } }
            }

            CommandAct.Ultracode -> {
                choice.copy(effort = ULTRACODE).takeIf { model(choice)?.effortLevels?.contains(ULTRACODE) == true }
            }

            else -> {
                null
            }
        }
}

private val KNOWN_AGENTS = setOf(CLAUDE, CODEX, CURSOR)

/** What the next message runs with. The ids are the server's. */
@Serializable
public data class AgentChoice(
    val agent: String,
    val model: String,
    val effort: String? = null,
    val permissionMode: String,
    val speed: PromptSpeed? = null,
) {
    public val isPlan: Boolean
        get() = permissionMode == PLAN

    public companion object {
        /** The agent does everything without asking first. */
        public const val FULL: String = "bypass"
        internal const val PLAN = "plan"
    }
}

private const val ULTRACODE = "ultracode"

/** Names of agents, models and efforts, the same ones everywhere in Zeros. */
public object AgentNames {
    /** The full name for menus. The server's own is the short one. */
    public fun agent(
        id: String,
        name: String = id,
    ): String =
        when (id) {
            CLAUDE -> "Claude Code"
            CODEX -> "Codex"
            CURSOR -> "Cursor"
            else -> name
        }

    /** Beside its agent, Claude's "Claude Opus 5.6" is only "Opus 5.6". Cursor's keeps its maker. */
    public fun model(
        label: String,
        agentName: String,
    ): String = label.removePrefix("$agentName ").ifEmpty { label }

    /** A readable name for a model that no list names, such as the one of an old chat. */
    public fun model(id: String): String {
        // A larger context, "[1m]", is the same model.
        val base = id.substringBefore('[')
        if (!base.startsWith("claude-")) return base
        val parts = base.removePrefix("claude-").split('-').filter { it.isNotEmpty() }
        val family = parts.firstOrNull { it.first().isLetter() } ?: return base
        // A date is no part of the version.
        val version = parts.filter { it.length <= 2 && it.all(Char::isDigit) }.ifEmpty { return base }
        return family.replaceFirstChar { it.uppercaseChar() } + " " + version.joinToString(".")
    }

    public fun effort(
        id: String,
        agent: String,
    ): String =
        when (id) {
            "low" -> "Low"
            "medium" -> "Medium"
            "high" -> "High"
            "xhigh" -> "Extra High"
            "max" -> "Max"
            ULTRACODE -> if (agent == CODEX) "Ultra" else "Ultracode"
            "persistent" -> "Persistent"
            else -> id
        }

    /**
     * The words of the button, "Opus 5.6 High". A chat keeps its model while the list of models can't load, so these
     * words never need it. Null when no agent is set up.
     */
    public fun button(
        choice: AgentChoice?,
        options: AgentOptions?,
    ): String? {
        if (choice == null) return null
        val listed = options?.model(choice)
        val model = listed?.let { model(it.label, options.agent(choice)?.name.orEmpty()) } ?: model(choice.model)
        return listOfNotNull(model, choice.effort?.let { effort(it, choice.agent) }).joinToString(" ")
    }
}
