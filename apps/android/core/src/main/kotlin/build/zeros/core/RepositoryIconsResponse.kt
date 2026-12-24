package build.zeros.core

import kotlinx.serialization.Serializable

/** `GET /v1/cloud-v2/organizations/{id}/repository-icons`. */
@Serializable
internal data class RepositoryIconsResponse(
    val icons: List<Entry>,
) {
    @Serializable
    data class Entry(
        val repository: String,
        val icon: SharedIcon,
    )
}

/** An icon that an owner or admin set for everyone in the organization. */
@Serializable
internal data class SharedIcon(
    val kind: String,
    val value: String?,
    /** With the kind `upload`. */
    val dataUrl: String?,
)
