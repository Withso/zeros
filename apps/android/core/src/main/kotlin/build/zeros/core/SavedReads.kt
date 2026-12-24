package build.zeros.core

import build.zeros.core.auth.AccountKey
import java.time.Instant

/** What the server answered, as text, and when. */
public data class SavedRead(
    val value: String,
    val savedAt: Instant,
)

/** Whose read it is. It goes when the account's access to that ends. */
public sealed interface SavedReadOwner {
    public data object Account : SavedReadOwner

    public data class Organization(
        val id: String,
    ) : SavedReadOwner

    public data class Workspace(
        val address: WorkspaceAddress,
    ) : SavedReadOwner
}

public data class SavedReadChange(
    val owner: SavedReadOwner,
    val name: String,
    /** Null erases it. */
    val value: String?,
)

/**
 * What an account last read, so a screen can open on it without a connection. It only ever helps a later launch, so
 * nothing here fails: what can't be read is missing, and what can't be saved is left out. So is everything of an
 * account, an organization or a workspace whose access ended.
 */
public interface SavedReads {
    public suspend fun read(
        account: AccountKey,
        owner: SavedReadOwner,
        name: String,
    ): SavedRead?

    /** The reads called [name] of every workspace in one organization. */
    public suspend fun readWorkspaces(
        account: AccountKey,
        organizationId: String,
        name: String,
    ): Map<WorkspaceAddress, SavedRead>

    /** All of [changes], or none. */
    public suspend fun save(
        account: AccountKey,
        changes: List<SavedReadChange>,
        at: Instant,
    )
}
