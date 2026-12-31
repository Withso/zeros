package build.zeros.core.create

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAccess
import build.zeros.core.composer.AgentOptions
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

@Serializable
public data class CreateBranch(
    val name: String,
    val isDefault: Boolean,
    val verified: Boolean = true,
)

@Serializable
public data class CreatePull(
    val number: Int,
    val title: String,
    val headBranch: String,
    val baseBranch: String,
    val headRepository: String?,
    val isDraft: Boolean,
) {
    public fun start(repository: String): CreateStart? =
        if (repository.equals(headRepository, true)) CreateStart(headBranch, number, baseBranch) else null
}

@Serializable
private class Branches(
    val branches: List<CreateBranch>,
)

@Serializable
private class Pulls(
    val pullRequests: List<CreatePull>,
)

@Serializable
private class Installed(
    val repositories: List<CreateRepository>?,
)

public class CreateCatalog(
    private val client: CloudClient,
    private val organizationId: String,
) {
    private val checked = mutableMapOf<CreateProject, Map<String, CreateProblem>>()
    private val checking = Mutex()
    private var connected = false

    public suspend fun projects(): CreateProjects {
        val list =
            try {
                client.get(organizationId, "cloud-projects", CreateProjects.serializer())
            } catch (failure: CloudFailure) {
                if (failure.status != 404) throw failure
                // Organizations without project support still create from their installed repositories.
                val installed = client.get(organizationId, "computer/repositories", Installed.serializer()).repositories
                CreateProjects(
                    installed.orEmpty().map {
                        CreateProject(
                            organizationId,
                            it.repository.substringAfter('/'),
                            listOf(it),
                            level = ServerValue.Known(ProjectLevel.Organization),
                        )
                    },
                    needsComputer = installed == null,
                )
            }
        if (list.projects.any {
                it.organizationId != organizationId || it.repositories.isEmpty() ||
                    (it.id == null && it.repositories.size > 1) ||
                    it.repositories.any { repo -> !valid(repo.repository) }
            } || list.projects.distinctBy { it.key }.size != list.projects.size
        ) {
            unreadable()
        }
        return list
    }

    public suspend fun branches(
        repository: String,
        query: String = "",
    ): List<CreateBranch> =
        searchBranches(
            client.get(organizationId, path(repository) + "/branches", Branches.serializer()).branches,
            query,
        )

    public suspend fun pulls(
        repository: String,
        query: String = "",
    ): List<CreatePull> =
        searchPulls(
            client.get(organizationId, path(repository) + "/pulls", Pulls.serializer()).pullRequests,
            query,
        )

    /** Check likely choices only. A later failed refresh leaves the last confirmed answer available. */
    public suspend fun access(
        project: CreateProject,
        refresh: Boolean = false,
    ): Map<String, CreateProblem> =
        checking.withLock {
            if (project.organizationId != organizationId || project.repositories.isEmpty()) unreadable()
            if (!refresh) checked[project]?.let { return@withLock it }
            val answer =
                try {
                    if (project.id == null) {
                        branches(project.repositories.single().repository)
                    } else {
                        val reply = client.warm(organizationId, project.id)
                        if (reply["ok"] != JsonPrimitive(true)) unreadable()
                    }
                    connected = true
                    emptyMap()
                } catch (failure: CloudFailure) {
                    if (failure.reason != CloudFailure.Reason.Refused) throw failure
                    val problem =
                        when (val reason = createProblem(failure.code)) {
                            CreateProblem.GitHub -> connectionProblem()
                            CreateProblem.GitHubExpired, CreateProblem.Sso, CreateProblem.NoAccess -> reason
                            else -> throw failure
                        }
                    val name =
                        project.repositories.find { it.repository.equals(failure.repository, true) }
                            ?: project.repositories.singleOrNull()
                    // Without a name the block applies to the choice as a whole.
                    mapOf((name?.repository ?: project.key) to problem)
                }
            checked[project] = answer
            answer
        }

    private suspend fun connectionProblem(): CreateProblem {
        if (connected) return CreateProblem.GitHubExpired
        val status = client.githubConnection(organizationId)
        if ("selectedMethod" !in status) unreadable()
        val method = status["selectedMethod"] as? JsonPrimitive ?: unreadable()
        val methods = status["methods"] as? JsonObject ?: unreadable()
        if (method == kotlinx.serialization.json.JsonNull) return CreateProblem.GitHub
        val details = methods[method.content] as? JsonObject ?: unreadable()
        return when ((details["health"] as? JsonPrimitive)?.content) {
            "expired", "invalid" -> CreateProblem.GitHubExpired
            "sso-required" -> CreateProblem.Sso
            "not-connected" -> CreateProblem.GitHub
            "not-installed" -> CreateProblem.NoAccess
            else -> throw CloudFailure(CloudFailure.Reason.Unreachable)
        }
    }

    public suspend fun agents(
        viewerId: String,
        workspaces: List<Workspace>,
    ): AgentOptions {
        val source =
            workspaces
                .filter {
                    it.organizationId == organizationId && it.creatorUserId == viewerId && it.archivedAt == null &&
                        (it.access(viewerId) as? WorkspaceAccess.Available)?.canExecute == true
                }.maxByOrNull { it.activeAt ?: it.createdAt }
        if (source == null) return client.connections(organizationId).options()
        val options = client.agentOptions(source.id)
        if (!options.workspaceId.equals(source.id, true)) unreadable()
        return options
    }

    private fun path(repository: String): String {
        if (!valid(repository)) unreadable()
        return "github/repositories/$repository"
    }

    private fun valid(repository: String): Boolean =
        repository.matches(Regex("[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")) &&
            repository.split('/').none { it == "." || it == ".." }

    private fun unreadable(): Nothing = throw CloudFailure(CloudFailure.Reason.Unreadable)
}

/** The server lists at most a hundred. It checks a typed name at creation. */
public fun searchBranches(
    branches: List<CreateBranch>,
    query: String,
): List<CreateBranch> {
    val name = query.trim()
    val matches = branches.filter { it.name.contains(name, true) }.sortedByDescending { it.isDefault }
    return if (matches.isEmpty() && branches.size == 100 && name.isNotEmpty()) {
        listOf(CreateBranch(name, false, verified = false))
    } else {
        matches
    }
}

public fun searchPulls(
    pulls: List<CreatePull>,
    query: String,
): List<CreatePull> =
    pulls.filter {
        it.title.contains(query.trim(), true) || it.headBranch.contains(query.trim(), true) ||
            "#${it.number}".contains(query.trim())
    }
