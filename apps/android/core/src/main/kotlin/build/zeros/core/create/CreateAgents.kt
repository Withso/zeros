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
                // Before the first workspace the organization lists model IDs without efforts or a default.
                val models =
                    allowed.map {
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
