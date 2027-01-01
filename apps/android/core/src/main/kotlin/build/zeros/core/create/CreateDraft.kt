package build.zeros.core.create

import build.zeros.core.composer.Draft
import build.zeros.core.composer.written
import build.zeros.core.rooms.openingWords
import kotlinx.serialization.Serializable

@Serializable
public data class CreateStart(
    val branch: String,
    val number: Int? = null,
    val baseBranch: String? = null,
)

@Serializable
public data class CreateDraft(
    val organizationId: String,
    val field: Draft = Draft(),
    val project: CreateProject? = null,
    val starts: Map<String, CreateStart> = emptyMap(),
    val mergeInto: String? = null,
    internal val revision: Long = 0,
    val origin: DraftOrigin? = null,
    val deliveries: List<String> = emptyList(),
    val sharedTiles: List<String> = emptyList(),
) {
    public fun choose(project: CreateProject): CreateDraft {
        require(project.organizationId == organizationId)
        return if (project.key == this.project?.key && project.repositories == this.project.repositories) {
            copy(project = project)
        } else {
            copy(project = project, starts = emptyMap(), mergeInto = null)
        }
    }

    public fun start(
        repository: String,
        source: CreateStart?,
    ): CreateDraft {
        require(project?.repositories?.any { it.repository == repository } == true)
        return copy(
            starts = if (source == null) starts - repository else starts + (repository to source),
            mergeInto = if (repository == project.repositories.first().repository) null else mergeInto,
        )
    }

    internal fun request(withoutSending: Boolean = false): CreateRequest {
        val selected = requireNotNull(project)
        require(selected.organizationId == organizationId)
        val first = selected.repositories.first().repository
        val source = starts[first]
        val pull = source?.takeIf { selected.repositories.size == 1 && it.number != null }
        val others =
            selected.repositories.drop(1).mapNotNull { repo ->
                starts[repo.repository]?.let { RepositoryBase(repo.repository, it.branch) }
            }
        return CreateRequest(
            organizationId,
            // Naming one repository also allows a legacy, single-checkout fallback during preparation.
            first.takeIf { selected.repositories.size == 1 },
            selected.id,
            sourceBranch = pull?.branch,
            baseBranch = if (pull == null) source?.branch else mergeInto ?: pull.baseBranch,
            repositories = others.ifEmpty { null },
            name = if (withoutSending) null else openingWords(field.words.written),
        )
    }

    override fun toString(): String = "CreateDraft"
}

@Serializable
internal data class CreateRequest(
    val organizationId: String,
    val repository: String?,
    val projectId: String?,
    val sourceBranch: String?,
    val baseBranch: String?,
    val repositories: List<RepositoryBase>?,
    val name: String?,
)

@Serializable
internal data class RepositoryBase(
    val repository: String,
    val baseBranch: String,
)
