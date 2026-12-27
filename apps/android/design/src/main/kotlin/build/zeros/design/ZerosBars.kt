package build.zeros.design

import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** The row at the top of a screen: one button at the start, and what belongs at the end. */
@Composable
public fun ZerosTopBar(
    modifier: Modifier = Modifier,
    content: @Composable RowScope.() -> Unit,
) {
    Row(
        modifier.fillMaxWidth().height(56.dp).padding(horizontal = 6.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
        content = content,
    )
}

@Composable
public fun ZerosIconButton(
    @DrawableRes icon: Int,
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    size: Dp = 22.dp,
    color: Color = ZerosColors.fg1,
) {
    ZerosIconButton(label, onClick, modifier) { Icon(painterResource(icon), null, Modifier.size(size), color) }
}

/** A flat button for anything small that isn't an icon. */
@Composable
public fun ZerosIconButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    isEnabled: Boolean = true,
    content: @Composable () -> Unit,
) {
    Box(
        modifier
            .size(48.dp)
            .clip(CircleShape)
            .clickable(isEnabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) { content() }
}

/** The menu at the bottom of the main screens. */
@Composable
public fun ZerosTabBar(
    modifier: Modifier = Modifier,
    content: @Composable RowScope.() -> Unit,
) {
    Row(
        modifier.fillMaxWidth().height(56.dp).selectableGroup(),
        horizontalArrangement = Arrangement.spacedBy(24.dp, Alignment.CenterHorizontally),
        verticalAlignment = Alignment.CenterVertically,
        content = content,
    )
}

@Composable
public fun ZerosTab(
    label: String,
    @DrawableRes icon: Int,
    @DrawableRes chosenIcon: Int,
    isChosen: Boolean,
    onClick: () -> Unit,
) {
    val touches = remember { MutableInteractionSource() }
    Box(
        Modifier
            .size(64.dp, 48.dp)
            .selectable(isChosen, touches, indication = null, role = Role.Tab, onClick = onClick)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier
                .size(44.dp, 32.dp)
                .clip(CircleShape)
                .background(if (isChosen) ZerosColors.selectedBg else Color.Transparent)
                .indication(touches, ripple()),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                painterResource(if (isChosen) chosenIcon else icon),
                contentDescription = null,
                modifier = Modifier.size(24.dp),
                tint = if (isChosen) ZerosColors.fg1 else ZerosColors.fg2,
            )
        }
    }
}
