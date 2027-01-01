package build.zeros.core.create

import build.zeros.core.known
import kotlinx.serialization.Serializable

/** Stored alongside the field so Android can restore a pending selection without replaying the words. */
@Serializable
public data class DraftOrigin(
    val repository: String? = null,
    val projectId: String? = null,
    val branch: String? = null,
    val fromLink: Boolean = false,
    val kept: Boolean = false,
    val pending: Boolean = false,
    val missing: Boolean = false,
) {
    public fun resolve(
        list: CreateProjects,
        draft: CreateDraft,
    ): CreateDraft {
        val matches =
            list.projects.filter {
                it.organizationId == draft.organizationId &&
                    if (projectId != null) {
                        it.id == projectId && it.repositories.any { repo -> repo.repository.equals(repository, true) }
                    } else {
                        it.repositories
                            .singleOrNull()
                            ?.repository
                            .equals(repository, true)
                    }
            }
        val organization = matches.filter { it.level?.known == ProjectLevel.Organization }
        val project = organization.ifEmpty { matches }.singleOrNull()
        val next = draft.copy(origin = copy(pending = false, missing = project == null))
        if (project == null) return next
        val selected = next.choose(project)
        if (branch == null) return selected
        return selected.start(project.repositories.single().repository, CreateStart(branch))
    }

    override fun toString(): String = "DraftOrigin"
}
