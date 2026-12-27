package build.zeros.design

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LocalContentColor
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** A card right above the message field. Its edge is always grey, whatever it says. */
@Composable
public fun ZerosCard(
    modifier: Modifier = Modifier,
    /** None for a card of rows, which bring their own. */
    padding: Dp = 14.dp,
    gap: Dp = 0.dp,
    content: @Composable ColumnScope.() -> Unit,
) {
    CompositionLocalProvider(LocalContentColor provides ZerosColors.fg1) {
        Column(
            modifier
                .fillMaxWidth()
                .clip(CardShape)
                .background(ZerosColors.bg2)
                .border(1.dp, ZerosColors.composerBorder, CardShape)
                .padding(padding),
            Arrangement.spacedBy(gap),
            content = content,
        )
    }
}

private val CardShape = RoundedCornerShape(20.dp)
