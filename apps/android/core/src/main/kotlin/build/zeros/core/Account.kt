package build.zeros.core

import kotlinx.serialization.Serializable

/** `GET /v1/me`. */
@Serializable
public data class MeResponse(
    val user: AccountUser,
    val organizations: List<Organization>,
)

@Serializable
public data class AccountUser(
    val id: String,
    val email: String,
    val displayName: String?,
    val avatarUrl: String?,
)

@Serializable
public data class Organization(
    val id: String,
    val name: String,
    val logo: String?,
    val role: String,
    val isPersonal: Boolean,
    val workspaceCapabilities: OrganizationWorkspaceCapabilities,
)

@Serializable
public data class OrganizationWorkspaceCapabilities(
    val local: Boolean,
    val cloud: Boolean,
)
