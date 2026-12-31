package build.zeros.composer.field

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import build.zeros.core.composer.Tile
import build.zeros.core.composer.WaitsFor

@Composable
public fun WaitingTiles(tiles: List<Tile>) {
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        tiles.forEach { TileCard(it, WaitsFor.Workspace, explains = false, local = true) }
    }
}
