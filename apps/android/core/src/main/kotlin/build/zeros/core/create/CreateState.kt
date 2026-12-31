package build.zeros.core.create

import build.zeros.core.Workspace
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.Draft
import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient

@Serializable
public enum class CreateStage {
    Waiting,
    Creating,
    Longer,
    Preparing,
    Checking,
    Unknown,
    Failed,
    Stopped,
}

@Serializable
public data class CreateMessage(
    val id: String,
    val field: Draft,
    val createdAt: Long,
) {
    override fun toString(): String = "CreateMessage"
}

@Serializable
public data class PendingCreate(
    val id: String,
    val startedAt: Long,
    val selection: CreateDraft,
    val field: Draft,
    val messages: List<CreateMessage>,
    val stage: CreateStage,
    val workspaceId: String? = null,
    val problem: CreateProblem? = null,
    val unreadableSubmoduleCount: Int? = null,
    val repository: String? = null,
    val branch: String? = null,
    val stopped: Boolean = false,
    val dispatched: Boolean = false,
    @Transient internal val visible: Boolean = false,
    internal val body: String,
    internal val key: String,
    internal val attempt: Long = 0,
    internal val targetSet: Boolean = false,
    internal val retryStart: Boolean = false,
    internal val terminal: Boolean = false,
    internal val uncertain: Boolean = false,
    /** A preparation reply can rule out a receipt for this attempt, even though it was dispatched. */
    internal val mayHaveReceipt: Boolean = dispatched,
    internal val stopRequested: Boolean = false,
) {
    public val nothingMade: Boolean get() = stopped && (!dispatched || terminal)

    public val active: Boolean get() =
        stage != CreateStage.Failed && stage != CreateStage.Stopped &&
            stage != CreateStage.Unknown

    override fun toString(): String = "PendingCreate($stage)"
}

@Serializable
public data class MadeWorkspace(
    val workspace: Workspace,
    private val chatId: String,
    val unreadableSubmoduleCount: Int?,
    val choice: AgentChoice?,
) {
    public val chat: ChatAddress get() = ChatAddress(checkNotNull(workspace.address), chatId)
}

@Serializable
public data class CreateState(
    val draft: CreateDraft,
    val pending: Map<String, PendingCreate> = emptyMap(),
    val made: Map<String, MadeWorkspace> = emptyMap(),
    val problem: CreateProblem? = null,
    val repository: String? = null,
    val branch: String? = null,
    val recent: List<String> = emptyList(),
    internal val refusedKey: String? = null,
    internal val refusedBody: String? = null,
    internal val owner: AccountKey? = null,
) {
    override fun toString(): String = "CreateState(${pending.size} pending)"
}
