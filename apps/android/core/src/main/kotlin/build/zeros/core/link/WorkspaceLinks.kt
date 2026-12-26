package build.zeros.core.link

import build.zeros.core.CloudClient
import build.zeros.core.StreamTransport
import kotlinx.coroutines.CoroutineScope
import java.time.Clock

/** The live connections of one organization's workspaces. They end with [scope]. */
public class WorkspaceLinks internal constructor(
    private val client: CloudClient,
    private val streams: StreamTransport,
    private val scope: CoroutineScope,
    private val clock: Clock,
) {
    private val opened = HashMap<String, WorkspaceConnection>()

    /** Always the same one for a workspace. It connects once someone needs it. */
    public fun open(workspaceId: String): WorkspaceConnection {
        val id = workspaceId.lowercase()
        return synchronized(opened) { opened.getOrPut(id) { WorkspaceConnection(id, client, streams, scope, clock) } }
    }

    /** The phone has a connection again, so the next tries don't wait. */
    internal fun retry(): Unit = synchronized(opened) { opened.values.toList() }.forEach { it.retry() }

    /** It was deleted, or this account can't see it any more. */
    internal fun remove(workspaceId: String) {
        synchronized(opened) { opened.remove(workspaceId.lowercase()) }?.end()
    }
}
