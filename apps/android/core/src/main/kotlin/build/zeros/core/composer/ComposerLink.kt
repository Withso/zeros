package build.zeros.core.composer

import build.zeros.core.CloudClient
import build.zeros.core.home.changesFiles
import build.zeros.core.link.WorkspaceLink
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.map

/** What the message field needs of one workspace, and of what the server knows about it. */
public class ComposerLink(
    public val workspaceId: String,
    public val link: WorkspaceLink,
    private val client: CloudClient,
    /** The network of the account that can queue files. Null for a standalone field. */
    public val online: StateFlow<Boolean>? = null,
    private val open: suspend () -> Unit,
) : SuggestionSource by LinkedSuggestions(link, client, workspaceId) {
    public val fileChanges: Flow<Unit> get() = link.frames.filter { it.changesFiles }.map {}

    public suspend fun agentOptions(): AgentOptions = client.agentOptions(workspaceId, withUsage = true)

    /** Keeps the workspace connected until it is cancelled, also while no screen shows it. */
    public suspend fun stayOpen(): Unit = open()
}
