package build.zeros.core

import build.zeros.core.trouble.LostWork
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.nullable
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.encoding.Decoder
import java.time.DateTimeException
import java.time.Instant
import java.time.OffsetDateTime

@Serializable
public enum class WorkspaceState {
    @SerialName("creating")
    Creating,

    @SerialName("running")
    Running,

    @SerialName("stopping")
    Stopping,

    @SerialName("stopped")
    Stopped,

    @SerialName("starting")
    Starting,

    @SerialName("deleting")
    Deleting,

    @SerialName("deleted")
    Deleted,

    @SerialName("failed")
    Failed,
}

@Serializable
public enum class AgentId {
    @SerialName("codex")
    Codex,

    @SerialName("claude")
    Claude,

    @SerialName("cursor")
    Cursor,
    ;

    /** As the server writes it. */
    public val wireName: String get() = serializer().descriptor.getElementName(ordinal)
}

/** A workspace as the server lists it, with the fields this app reads. */
@Serializable
public data class Workspace(
    val id: String,
    val organizationId: String,
    val creatorUserId: String?,
    val placement: ServerValue<Placement>,
    val name: String,
    val number: Int?,
    val title: String?,
    val repository: String,
    val branch: String,
    val baseBranch: String,
    val state: ServerValue<WorkspaceState>,
    val errorCode: String?,
    val activeAt: String?,
    val archivedAt: String?,
    val createdAt: String,
    val updatedAt: String,
    val setup: WorkspaceSetup?,
    val github: WorkspacePullRequest?,
    /** Its pull requests count instead of [github] where the workspace has more than one repository. */
    val repositories: List<WorkspaceRepository>?,
    val project: WorkspaceProject?,
    /** Whether this account follows the workspace of someone else, or pinned it. Null where nobody shares. */
    val following: Boolean?,
    val pinned: Boolean?,
    val readOnly: Boolean?,
    val canExecute: Boolean?,
    val canManage: Boolean?,
    val capabilities: WorkspaceCapabilities,
    /** What a restart couldn't bring back. Null for everyone but the creator. */
    val lostWork: LostWork? = null,
    /** Who made it. Its creator can have become someone else since. */
    val createdByUserId: String? = null,
    /** 1 where sessions can be named, closed and reopened. */
    val chatEdits: Int? = null,
    /** It failed, and starting it can still bring it back. */
    val recoverable: Boolean? = null,
    /** Where its first repository lies on its machine. */
    val checkoutPath: String? = null,
    /** Only this person sees it, though it belongs to an organization. Null where it isn't private. */
    val privateOwnerUserId: String? = null,
    val personStoppedAt: String? = null,
    val preparing: String? = null,
    /** Until when using the sleeping workspace wakes it. Empty when only its button does. Null without the sleep rules. */
    @Serializable(with = EmptyForNull::class)
    val wakesOnUseUntil: String? = null,
    /** A create receipt can carry just the ID before the detail includes the project name. */
    val projectId: String? = null,
) {
    /** Null for a placement this version doesn't know: such a workspace is listed, but never opened or sent to. */
    public val address: WorkspaceAddress?
        get() = placement.known?.let { WorkspaceAddress(it, organizationId, id) }

    /** The server runs the sleep rules, and the workspace slept before. */
    public val sleepsByRules: Boolean get() = wakesOnUseUntil != null

    /** Null where the server's words can't be read. */
    public val madeAt: Instant? get() = instantOf(createdAt)

    /** The name a person gave it, or else its first one. */
    public val displayName: String get() = title ?: name

    /** The part of `owner/name` that people know its repository by. */
    public val repositoryName: String get() = repository.substringAfterLast('/')

    public fun access(viewerId: String): WorkspaceAccess {
        if (placement.known != Placement.Cloud || creatorUserId == null) return WorkspaceAccess.Unavailable
        // A personal organization's workspaces carry no sharing fields: their creator may do everything.
        val isCreator = creatorUserId == viewerId
        return WorkspaceAccess.Available(
            canExecute = readOnly != true && (canExecute ?: isCreator),
            canManage = canManage ?: isCreator,
        )
    }
}

public sealed interface WorkspaceAccess {
    public data class Available(
        val canExecute: Boolean,
        val canManage: Boolean,
    ) : WorkspaceAccess

    /** This version of the app can't act on the workspace, however often it asks. */
    public data object Unavailable : WorkspaceAccess
}

@Serializable
public data class WorkspaceSetup(
    val state: String,
    val exitCode: Int?,
    val reason: String?,
    /** In milliseconds. */
    val startedAt: Long? = null,
    val finishedAt: Long? = null,
)

@Serializable
public data class WorkspacePullRequest(
    val headSha: String?,
    @SerialName("prNumber") val number: Int?,
    @SerialName("prState") val state: String?,
    @SerialName("prUrl") val url: String?,
    @SerialName("prTitle") val title: String? = null,
    /** Absent, it is the original checkout. An explicit null means detached HEAD. */
    @Serializable(with = EmptyForNull::class)
    val branch: String? = null,
    val baseBranch: String? = null,
    /** GitHub's number, once the checkout is reported. */
    val repositoryId: String? = null,
)

/** Keeps an explicit null apart from an absent field, even after saving with explicitNulls off. */
private object EmptyForNull : KSerializer<String?> by String.serializer().nullable {
    override fun deserialize(decoder: Decoder): String = String.serializer().nullable.deserialize(decoder) ?: ""
}

/** Where the first repository lies in a workspace with several. The agent starts one folder above it there. */
public val Workspace.sharedCheckoutPath: String?
    get() = repositories.orEmpty().takeIf { it.size > 1 }?.firstNotNullOfOrNull { it.checkoutPath }

@Serializable
public data class WorkspaceRepository(
    val repository: String,
    val github: WorkspacePullRequest?,
    /** Where it lies on the workspace's machine. */
    val checkoutPath: String? = null,
    /** The one that is checked out, and the one it goes back into. */
    val branch: String? = null,
    val baseBranch: String? = null,
    val setup: WorkspaceSetup? = null,
)

@Serializable
public data class WorkspaceProject(
    val id: String,
    val name: String,
)

@Serializable
public data class WorkspaceCapabilities(
    val terminal: Boolean,
    val files: Boolean,
    val git: Boolean,
    val agents: List<ServerValue<AgentId>>,
    val promptOutbox: Int?,
    val githubPullRequests: Int? = null,
)

/** `GET /v1/cloud-v2/workspaces/{id}`, and the answer to starting or stopping one. */
@Serializable
public data class WorkspaceResponse(
    val workspace: Workspace,
    val submoduleNotice: String? = null,
    val unreadableSubmoduleCount: Int? = null,
)

internal fun instantOf(text: String?): Instant? =
    try {
        text?.let { OffsetDateTime.parse(it).toInstant() }
    } catch (_: DateTimeException) {
        null
    }
