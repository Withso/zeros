package build.zeros.session

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import build.zeros.core.home.Connection
import build.zeros.core.home.OrganizationHome
import build.zeros.design.ZerosLoader

/** One open workspace, with the session that was looked at last. */
@Composable
public fun SessionScreen(
    home: OrganizationHome,
    workspaceId: String,
    connection: Connection,
    onBack: () -> Unit,
) {
    val state by home.state.collectAsState()
    val row = state.rows.firstOrNull { it.id == workspaceId }
    // What an agent finishes here is seen at once.
    DisposableEffect(home, workspaceId) {
        home.show(workspaceId)
        onDispose { home.show(null) }
    }
    SessionFrame(
        title = SessionTitle(row?.name.orEmpty(), row?.workspace?.repository.orEmpty()),
        onBack = onBack,
        onSessions = null,
        onMore = null,
        isCovered = false,
    ) { Box(Modifier.fillMaxSize(), Alignment.Center) { ZerosLoader() } }
}
