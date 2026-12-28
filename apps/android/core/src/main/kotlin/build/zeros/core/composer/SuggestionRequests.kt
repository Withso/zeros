package build.zeros.core.composer

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.WireJson
import build.zeros.core.home.PullRequestState
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceLink
import build.zeros.core.link.request
import build.zeros.core.pulls.needsConnection
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** How the lists reach a workspace. */
public interface SuggestionSource {
    /** Only a workspace that is awake can name its files and skills, and no list wakes it. */
    public val state: StateFlow<LinkState>

    /** An operation of the workspace over the live connection. Throws [CloudFailure]. */
    public suspend fun ask(
        operation: String,
        parameters: JsonObject,
    ): JsonElement

    /** `POST /v1/cloud-v2/workspaces/{id}/github` with this body. It is answered while the workspace sleeps, too. */
    public suspend fun askGithub(body: JsonObject): JsonElement

    public suspend fun openPulls(
        organizationId: String,
        repository: String,
    ): JsonObject
}

/** The way an open session has. */
public class LinkedSuggestions(
    private val link: WorkspaceLink,
    private val client: CloudClient,
    private val workspaceId: String,
) : SuggestionSource {
    override val state: StateFlow<LinkState> get() = link.state

    override suspend fun ask(
        operation: String,
        parameters: JsonObject,
    ): JsonElement = link.request(operation, parameters)

    override suspend fun openPulls(
        organizationId: String,
        repository: String,
    ): JsonObject {
        val name = repository.split('/').joinToString("/") { client.encoded(it) }
        return client.get(organizationId, "github/repositories/$name/pulls", JsonObject.serializer())
    }

    override suspend fun askGithub(body: JsonObject): JsonElement = client.github(workspaceId, body)
}

/** The workspace the lists are about. */
public data class SuggestionPlace(
    val organizationId: String,
    val workspaceId: String,
    /** Where the repository lies in the workspace, so the file of a skill gets its short path. */
    val checkoutPath: String? = null,
    /** The names of its repositories by their folders, where it has several. */
    val repositories: Map<String, String> = emptyMap(),
    val repository: String? = null,
) {
    /** The name that the Mac gives a workspace of Cloud. */
    internal val key: String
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
        limit: Int = MOST_PATHS,
    ): List<String> =
        source
            .request<FilesResult>("file.tree") {
                put("workspaceId", key)
                put("limit", limit)
                put("includeIgnored", true)
                put("query", query)
                repository?.let { put("repository", it) }
            }.files

    internal suspend fun skills(
        source: SuggestionSource,
        agent: String,
    ): List<SlashCommand> =
        skillFiles(source, agent)
            .map {
                SlashCommand(
                    name = it.id,
                    description = it.description?.ifEmpty { null } ?: it.name,
                    kind = SlashCommand.Kind.Skill,
                    label = it.name,
                    path = checkoutPath?.let { root -> it.path?.inside(root) },
                )
            }

    private suspend fun skillFiles(
        source: SuggestionSource,
        agent: String,
    ): List<SkillsResult.Skill> =
        source
            .request<SkillsResult>("skills.list") {
                put("workspaceId", key)
                put("cwd", key)
                put("agentId", agent)
            }.skills

    /** A skill may live outside the checkout. Its body travels with the list and never goes into the draft. */
    internal suspend fun skill(
        source: SuggestionSource,
        agent: String,
        pill: Pill.Skill,
    ): PillContents {
        val file =
            skillFiles(source, agent).singleOrNull {
                it.name == pill.label &&
                    (it.id == pill.name || it.name == pill.name)
            }
        val text = file?.body ?: file?.content ?: return PillContents.Missing
        return PillContents.Skill(text)
    }

    internal suspend fun folder(
        source: SuggestionSource,
        folder: Pill.Folder,
    ): PillContents {
        val root = folder.path.substringBefore('/')
        val repository = if (repositories.isEmpty()) null else repositories[root] ?: return PillContents.Missing
        val path = if (repository == null) folder.path else folder.path.substringAfter('/', "")
        val prefix = if (path.isEmpty()) "" else "$path/"
        val files = filesOf(source, prefix, repository, FOLDER_LIMIT)
        // The worker also returns fuzzy matches from outside the requested folder.
        val names = files.filter { it.startsWith(prefix) }.map { it.removePrefix(prefix) }.sorted()
        return PillContents.Folder(folder.path, names, files.size == FOLDER_LIMIT)
    }

    internal suspend fun pullRequests(source: SuggestionSource): Pulls =
        coroutineScope {
            val branch = async { readPulls { branchPulls(source) } }
            val open =
                repository?.let { name ->
                    readPulls {
                        val reply = source.openPulls(organizationId, name)
                        WireJson.decodeFromJsonElement<OpenPulls>(reply).pullRequests
                    }
                }
            val here = branch.await()
            val combined = (here.items + open?.items.orEmpty()).distinctBy { it.number }
            if (combined.isEmpty() && (here.disconnected || open?.disconnected == true)) {
                Pulls(emptyList(), disconnected = true)
            } else {
                if (combined.isEmpty() && (here.failed || open?.failed == true)) {
                    throw CloudFailure(CloudFailure.Reason.Unreachable)
                }
                Pulls(combined)
            }
        }

    private suspend fun branchPulls(source: SuggestionSource): List<PullRequestAnswer> {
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
        private const val FOLDER_LIMIT = 1_000
    }
}

private fun String.inside(root: String): String? =
    removePrefix(root.trimEnd('/') + "/").takeIf { it != this && it.isNotEmpty() }

private suspend inline fun <reified T> SuggestionSource.request(
    operation: String,
    crossinline parameters: JsonObjectBuilder.() -> Unit,
): T = WireJson.decodeFromJsonElement(ask(operation, buildJsonObject { parameters() }))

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
        val body: String? = null,
        val content: String? = null,
    )
}

internal class Pulls(
    val items: List<PullRequestAnswer>,
    val disconnected: Boolean = false,
    val failed: Boolean = false,
)

private suspend fun readPulls(read: suspend () -> List<PullRequestAnswer>): Pulls =
    try {
        Pulls(read())
    } catch (failure: CloudFailure) {
        Pulls(emptyList(), disconnected = failure.needsConnection, failed = true)
    } catch (_: IllegalArgumentException) {
        Pulls(emptyList(), failed = true)
    }

@Serializable
private class OpenPulls(
    val pullRequests: List<PullRequestAnswer>,
)

@Serializable
private class PullRequestsAnswer(
    val result: List<PullRequestAnswer>,
)

@Serializable
internal data class PullRequestAnswer(
    val number: Int,
    val title: String,
    val url: String,
    private val state: String? = null,
    private val isDraft: Boolean = false,
) {
    /** As on Home, any state this version doesn't know is open. */
    val shown: PullRequestState
        get() =
            when (state) {
                "draft" -> PullRequestState.Draft
                "merged" -> PullRequestState.Merged
                "closed" -> PullRequestState.Closed
                else -> if (isDraft) PullRequestState.Draft else PullRequestState.Open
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
