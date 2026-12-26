package build.zeros.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** `GET /v1/cloud-v2/workspaces`. */
@Serializable
public data class WorkspaceListResponse(
    val workspaces: List<Workspace>,
    val teamSharing: Int?,
    val nextCursor: String?,
)

@Serializable
public enum class ArchivedFilter(
    public val wireName: String,
) {
    @SerialName("exclude")
    Exclude("exclude"),

    @SerialName("only")
    Only("only"),
}

public data class WorkspaceListQuery(
    val organizationId: String,
    val archived: ArchivedFilter = ArchivedFilter.Exclude,
    val limit: Int = 50,
    val cursor: String? = null,
    val mine: Boolean = false,
) {
    public val parameters: List<Pair<String, String>>
        get() =
            buildList {
                add("organizationId" to organizationId)
                add("archived" to archived.wireName)
                add("limit" to limit.coerceIn(1, MAX_PAGE).toString())
                cursor?.let { add("cursor" to it) }
                if (mine) add("mine" to "1")
            }

    /**
     * The page's workspaces that this query asked for. A personal organization answers with everything its creator has,
     * archived or not, and without the sharing field.
     */
    public fun workspacesIn(page: WorkspaceListResponse): List<Workspace> =
        if (page.teamSharing != null) {
            page.workspaces
        } else {
            page.workspaces.filter { (it.archivedAt != null) == (archived == ArchivedFilter.Only) }
        }

    /** The next page keeps every filter: the server's cursor doesn't carry them. */
    public fun next(page: WorkspaceListResponse): WorkspaceListQuery? = page.nextCursor?.let { copy(cursor = it) }

    internal companion object {
        const val MAX_PAGE = 200
    }
}
