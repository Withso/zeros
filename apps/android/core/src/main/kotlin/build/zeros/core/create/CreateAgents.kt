package build.zeros.core.create

import build.zeros.core.AgentId
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.AgentNames
import build.zeros.core.composer.AgentOptions
import kotlinx.serialization.Serializable

@Serializable
internal class Connections(
    val connections: List<Connection>,
) {
    fun options(): AgentOptions {
        val agents =
            AgentId.entries.map { agent ->
                val id = agent.wireName
                val allowed = connections.firstOrNull { it.provider == id && it.connected }?.models.orEmpty()
                // Connections include models that need live discovery or a newer runtime.
                val models =
                    allowed.filter { it in agent.beforeDiscovery }.map {
                        AgentOptions.Model(
                            it,
                            AgentNames.model(it),
                            emptyList(),
                            null,
                            supportsFast = false,
                        )
                    }
                AgentOptions.Agent(id, AgentNames.agent(id), models.isNotEmpty(), null, models)
            }
        return AgentOptions("", agents, emptyList(), AgentChoice.FULL)
    }
}

@Serializable
internal class Connection(
    val provider: String,
    val connected: Boolean,
    val models: List<String>,
)

/** Only rows offered by the cloud picker without a live workspace. Unknown rows wait for agent-options. */
private val AgentId.beforeDiscovery: Set<String>
    get() =
        when (this) {
            AgentId.Claude -> CLAUDE
            AgentId.Codex -> CODEX
            AgentId.Cursor -> CURSOR
        }

private val CLAUDE =
    setOf(
        "claude-fable-5-2[1m]",
        "claude-fable-5-1[1m]",
        "claude-fable-5[1m]",
        "claude-opus-5-5[1m]",
        "claude-opus-5[1m]",
        "claude-opus-4-8[1m]",
        "claude-sonnet-5-5[1m]",
        "claude-sonnet-5[1m]",
        "claude-haiku-5-5",
        "claude-haiku-4-5",
    )
private val CODEX =
    setOf(
        "gpt-6.3-astra",
        "gpt-6.2-sol",
        "gpt-6.2-astra",
        "gpt-6-astra",
        "gpt-6.1-sol",
        "gpt-6.1-terra",
        "gpt-6-sol",
        "gpt-6-luna",
    )
private val CURSOR = setOf("default", "grok-4.7", "grok-4.6", "composer-2.5")
