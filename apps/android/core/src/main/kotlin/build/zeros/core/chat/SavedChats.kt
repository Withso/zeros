package build.zeros.core.chat

import build.zeros.core.Placement
import build.zeros.core.auth.AccountKey

/**
 * The sessions an account has read, so they open without a connection. As with [build.zeros.core.SavedReads], nothing
 * here fails, and nothing is kept of what the account can't see any more.
 */
public interface SavedChats {
    public suspend fun transcript(
        account: AccountKey,
        chat: ChatAddress,
    ): Transcript?

    /**
     * Saves all of it, or nothing and returns false. With [last], which is the copy that is there now, only what differs
     * from it has to be written.
     */
    public suspend fun save(
        account: AccountKey,
        chat: ChatAddress,
        transcript: Transcript,
        last: Transcript?,
    ): Boolean

    public suspend fun erase(
        account: AccountKey,
        chat: ChatAddress,
    )

    /** All of a workspace, in whichever organization it is. */
    public suspend fun eraseWorkspace(
        account: AccountKey,
        placement: Placement,
        workspaceId: String,
    )

    /** All of the organization's workspaces except [workspaceIds]. */
    public suspend fun eraseOthers(
        account: AccountKey,
        organizationId: String,
        placement: Placement,
        workspaceIds: Set<String>,
    )
}
