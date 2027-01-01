package build.zeros.home

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import build.zeros.core.create.CreateStage
import build.zeros.core.create.PendingCreate
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosFieldBox
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosType

@Composable
internal fun PendingRow(
    item: PendingCreate,
    open: (String) -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button) { open(item.id) }
            .heightIn(min = 56.dp)
            .padding(horizontal = 16.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(20.dp), Alignment.Center) {
            if (item.active) ZerosLoader(size = 16.dp, color = ZerosColors.fg2)
        }
        Column {
            Text(stringResource(R.string.creating_title), color = ZerosColors.fg1, style = ZerosType.body)
            val failed = item.stage == CreateStage.Failed
            Text(
                stringResource(
                    when {
                        failed -> R.string.creating_failed
                        item.stopped || item.stage == CreateStage.Unknown -> R.string.home_check_again
                        else -> R.string.creating_home
                    },
                ),
                color = if (failed) ZerosColors.redText else ZerosColors.fg3,
                style = ZerosType.small,
            )
        }
    }
}

@Composable
internal fun DisabledComposer() {
    ZerosFieldBox(
        Modifier
            .readableWidth()
            .padding(horizontal = 12.dp, vertical = 4.dp)
            .alpha(.55f)
            .semantics { disabled() },
    ) {
        Icon(painterResource(R.drawable.ic_plus), null, Modifier.size(48.dp).padding(14.dp), ZerosColors.fg1)
        Text(stringResource(R.string.home_cloud_off), color = ZerosColors.fg3, style = ZerosType.body)
    }
}
