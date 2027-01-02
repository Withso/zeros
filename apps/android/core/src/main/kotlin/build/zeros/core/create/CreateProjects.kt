package build.zeros.core.create

import build.zeros.core.Organization
import build.zeros.core.ServerValue
import build.zeros.core.composer.AgentOptions
import build.zeros.core.known
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
public enum class ProjectLevel {
    @SerialName("organization")
    Organization,

    @SerialName("personal")
    Personal,
}

@Serializable
public enum class CopyState {
    @SerialName("building")
    Building,

    @SerialName("ready")
    Ready,
}

@Serializable
public enum class ComputerState {
    @SerialName("ready")
    Ready,

    @SerialName("preparing")
    Preparing,

    @SerialName("failed")
    Failed,

    @SerialName("unavailable")
    Unavailable,
}

@Serializable
public data class CreateRepository(
    val repository: String,
    val defaultBranch: String?,
    /** GitHub's number, which stays when the repository is renamed. */
    val repositoryId: String? = null,
)

@Serializable
public data class CreateProject(
    val organizationId: String,
    val name: String,
    val repositories: List<CreateRepository>,
    val id: String? = null,
    val level: ServerValue<ProjectLevel>? = null,
    val readyCopy: ServerValue<CopyState>? = null,
) {
    public val key: String get() = id ?: repositories.single().repository
}

@Serializable
public data class ComputerBase(
    val state: ServerValue<ComputerState>,
)

@Serializable
public data class CreateProjects(
    val projects: List<CreateProject>,
    val base: ComputerBase? = null,
    val needsComputer: Boolean = false,
) {
    public fun search(query: String): List<CreateProject> =
        projects.filter { project ->
            project.name.contains(query.trim(), true) ||
                project.repositories.any { it.repository.contains(query.trim(), true) }
        }

    public fun problem(
        organization: Organization,
        draft: CreateDraft,
        agents: AgentOptions?,
        access: Map<String, CreateProblem> = emptyMap(),
    ): CreateProblem? {
        if (!organization.workspaceCapabilities.cloud ||
            base?.state?.known == ComputerState.Unavailable
        ) {
            return CreateProblem.CloudOff
        }
        if (organization.seat == "hold") return CreateProblem.Hold
        if (organization.seat == "free") return CreateProblem.Pro
        if (needsComputer) {
            return if (organization.role in
                setOf("admin", "owner")
            ) {
                CreateProblem.Build
            } else {
                CreateProblem.AskAdmin
            }
        }
        if (projects.isEmpty()) return CreateProblem.NoProjects
        val selected =
            projects.find { it.organizationId == organization.id && it.key == draft.project?.key }
                ?: return CreateProblem.ChooseProject
        if (selected.repositories.map { it.repository } !=
            draft.project?.repositories?.map { it.repository }
        ) {
            return CreateProblem.ChooseProject
        }
        access[selected.key]?.let { return it }
        selected.repositories.firstNotNullOfOrNull { access[it.repository] }?.let { return it }
        if (agents != null) {
            if (agents.offered.isEmpty()) return CreateProblem.NoAgents
            val choice = draft.field.choice
            if (choice != null &&
                agents.offered.none { agent ->
                    agent.id == choice.agent &&
                        agent.models.any { model ->
                            model.id == choice.model &&
                                (choice.effort == null || choice.effort in model.effortLevels) &&
                                (choice.speed == null || model.supportsFast != false)
                        }
                }
            ) {
                return CreateProblem.Agent
            }
        }
        return CreateProblem.Building.takeIf { selected.readyCopy?.known == CopyState.Building }
    }
}

@Serializable
public enum class CreateProblem {
    CloudOff,
    Pro,
    Hold,
    Build,
    AskAdmin,
    NoProjects,
    ChooseProject,
    NoAgents,
    Agent,
    Building,
    NoAccess,
    GitHub,
    GitHubExpired,
    Sso,
    BranchGone,
    Archived,
    Deleted,
    Failed,
    Rebuild,
}

public fun createProblem(code: String?): CreateProblem =
    when (code) {
        "cloud_unavailable" -> CreateProblem.CloudOff

        "pro_required" -> CreateProblem.Pro

        "organization_member_on_hold" -> CreateProblem.Hold

        "cloud_computer_build_required", "cloud_computer_rebuild_required" -> CreateProblem.Rebuild

        "repository_not_in_project", "repository_not_installed", "project_unavailable" -> CreateProblem.ChooseProject

        "repository_branch_not_found", "repository_branch_required" -> CreateProblem.BranchGone

        "github_connection_required", "github_authorization_required" -> CreateProblem.GitHub

        "github_authorization_expired", "github_reconnect_required" -> CreateProblem.GitHubExpired

        "github_sso_required" -> CreateProblem.Sso

        "github_cloud_access_denied", "github_repository_unavailable", "github_access_denied",
        "cloud_source_access_denied", "github_repository_not_found",
        "github_repository_access_required", "github_access_required", "github_app_access_required",
        -> CreateProblem.NoAccess

        else -> CreateProblem.Failed
    }
