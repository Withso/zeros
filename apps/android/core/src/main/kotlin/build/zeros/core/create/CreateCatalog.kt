package build.zeros.core.create

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAccess
import build.zeros.core.composer.AgentOptions
import kotlinx.serialization.Serializable

@Serializable
public data class CreateBranch(
    val name: String,
    val isDefault: Boolean,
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
        client
            .get(organizationId, path(repository) + "/branches", Branches.serializer())
            .branches
            .filter { it.name.contains(query.trim(), true) }
            .sortedByDescending { it.isDefault }

    public suspend fun pulls(
        repository: String,
        query: String = "",
    ): List<CreatePull> =
        client.get(organizationId, path(repository) + "/pulls", Pulls.serializer()).pullRequests.filter {
            it.title.contains(query.trim(), true) || it.headBranch.contains(query.trim(), true) ||
                "#${it.number}".contains(query.trim())
        }

    public suspend fun access(project: CreateProject): Map<String, CreateProblem> {
        if (project.organizationId != organizationId) unreadable()
        return buildMap {
            for (repo in project.repositories) {
                try {
                    branches(repo.repository)
                } catch (failure: CloudFailure) {
                    val problem = createProblem(failure.code)
                    if (problem != CreateProblem.GitHub && problem != CreateProblem.NoAccess) throw failure
                    put(repo.repository, problem)
                }
            }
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
