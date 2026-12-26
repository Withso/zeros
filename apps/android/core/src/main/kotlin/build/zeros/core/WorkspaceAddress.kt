package build.zeros.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** Where a workspace runs. This version opens only [Cloud]. */
@Serializable
public enum class Placement(
    public val wireName: String,
) {
    @SerialName("cloud")
    Cloud("cloud"),

    @SerialName("local")
    Local("local"),

    @SerialName("remote")
    Remote("remote"),
}

/** Names one workspace in routes, requests and saved data. Placement is part of it, so keys stay valid when more open. */
public data class WorkspaceAddress(
    val placement: Placement,
    val organizationId: String,
    val workspaceId: String,
)
