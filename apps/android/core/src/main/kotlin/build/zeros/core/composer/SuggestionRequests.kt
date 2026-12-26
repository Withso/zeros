package build.zeros.core.composer

import build.zeros.core.WireJson
import build.zeros.core.home.PullRequestState
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** How the lists reach a workspace. */
public interface SuggestionSource {
    /** Only a workspace that is awake can name its files and skills, and no list wakes it. */
    public val isAsleep: StateFlow<Boolean>

    /**
     * Sends a message of this [type] with [fields] over the live connection and waits for the answer to it, either the
     * whole message or only its `result`. Throws when there is no answer.
     */
    public suspend fun ask(
        type: String,
        fields: JsonObject,
    ): JsonElement

    /** `POST /v1/cloud-v2/workspaces/{id}/github` with this body. It is answered while the workspace sleeps, too. */
    public suspend fun askGithub(body: JsonObject): JsonElement
}

/** The workspace the lists are about. */
public data class SuggestionPlace(
    val organizationId: String,
    val workspaceId: String,
    /** Where the repository lies in the workspace, so the file of a skill gets its short path. */
    val checkoutPath: String? = null,
    /** The names of its repositories by their folders, where it has several. */
    val repositories: Map<String, String> = emptyMap(),
) {
    /** The name that the Mac gives a workspace of Cloud. */
    private val key: String
        get() = "cloud://$organizationId/$workspaceId".lowercase()

    /** Up to [MOST_PATHS] files, the best ones for [query] first. */
    internal suspend fun files(
        source: SuggestionSource,
        query: String,
    ): List<String> {
        if (repositories.isEmpty()) return filesOf(source, query, null)
        return repositories.flatMap { (folder, name) -> filesOf(source, query, name).map { "$folder/$it" } }
    }

    private suspend fun filesOf(
        source: SuggestionSource,
        query: String,
        repository: String?,
    ): List<String> =
        source
            .request<FilesResult>("file.tree") {
                put("workspaceId", key)
                put("limit", MOST_PATHS)
                put("includeIgnored", true)
                put("query", query)
                repository?.let { put("repository", it) }
            }.files

    internal suspend fun skills(
        source: SuggestionSource,
        agent: String,
    ): List<SlashCommand> =
        source
            .request<SkillsResult>("skills.list") {
                put("workspaceId", key)
                put("cwd", key)
                put("agentId", agent)
            }.skills
            .map {
                SlashCommand(
                    name = it.id,
                    description = it.description?.ifEmpty { null } ?: it.name,
                    kind = SlashCommand.Kind.Skill,
                    label = it.name,
                    path = checkoutPath?.let { root -> it.path?.inside(root) },
                )
            }

    /** The one that changed last comes first. */
    internal suspend fun pullRequests(source: SuggestionSource): List<PullRequestAnswer> {
        val body =
            buildJsonObject {
                put("op", "gh.prList")
                putJsonObject("params") { put("state", "all") }
            }
        return WireJson.decodeFromJsonElement<PullRequestsAnswer>(source.askGithub(body)).result
    }

    internal companion object {
        /** An answer with fewer files names all that fit. */
        const val MOST_PATHS = 64
    }
}

private fun String.inside(root: String): String? =
    removePrefix(root.trimEnd('/') + "/").takeIf { it != this && it.isNotEmpty() }

private suspend inline fun <reified T> SuggestionSource.request(
    op: String,
    crossinline params: JsonObjectBuilder.() -> Unit,
): T {
    val answer =
        ask(
            "WORKSPACE_REQUEST",
            buildJsonObject {
                put("op", op)
                putJsonObject("params") { params() }
            },
        ).jsonObject
    if (answer["type"]?.jsonPrimitive?.content == "WORKSPACE_ERROR") throw SerializationException("$op was refused")
    return WireJson.decodeFromJsonElement(answer["result"] ?: answer)
}

@Serializable
private class FilesResult(
    val files: List<String>,
)

@Serializable
private class SkillsResult(
    val skills: List<Skill>,
) {
    @Serializable
    class Skill(
        val id: String,
        val name: String,
        val description: String?,
        val path: String?,
    )
}

@Serializable
private class PullRequestsAnswer(
    val result: List<PullRequestAnswer>,
)

@Serializable
internal data class PullRequestAnswer(
    val number: Int,
    val title: String,
    val url: String,
    private val state: String?,
) {
    /** As on Home, any state this version doesn't know is open. */
    val shown: PullRequestState
        get() =
            when (state) {
                "draft" -> PullRequestState.Draft
                "merged" -> PullRequestState.Merged
                "closed" -> PullRequestState.Closed
                else -> PullRequestState.Open
            }
}

/**
 * What a running agent says it knows, from the message `AGENT_SESSION_UPDATE` of the live connection. Null for every
 * other update.
 */
public fun commandsFound(message: JsonObject): List<SlashCommand>? {
    val update =
        try {
            WireJson.decodeFromJsonElement<SessionUpdate>(message).notification?.update
        } catch (_: IllegalArgumentException) {
            null
        }
    if (update?.sessionUpdate != "available_commands_update") return null
    return update.availableCommands?.map {
        val kind = if (it.kind == "skill") SlashCommand.Kind.Skill else SlashCommand.Kind.Command
        SlashCommand(it.name, it.description.orEmpty(), kind)
    }
}

@Serializable
private class SessionUpdate(
    val notification: Notification?,
) {
    @Serializable
    class Notification(
        val update: Update?,
    )

    @Serializable
    class Update(
        val sessionUpdate: String?,
        val availableCommands: List<Command>?,
    )

    @Serializable
    class Command(
        val name: String,
        val description: String?,
        val kind: String?,
    )
}
