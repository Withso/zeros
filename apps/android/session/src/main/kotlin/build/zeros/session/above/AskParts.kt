package build.zeros.session.above

import androidx.annotation.DrawableRes
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredHeight
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.WaitingAsk
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.session.R

/**
 * The card of what an agent asks. The next one looks out behind it. While its answer is on the way it is paler and takes
 * no tap, and one that didn't arrive says so above the buttons.
 */
@Composable
internal fun AskCard(
    waiting: WaitingAsk,
    /** How many wait with it. */
    count: Int,
    @DrawableRes icon: Int?,
    title: String,
    modifier: Modifier = Modifier,
    note: String? = null,
    noteColor: Color = ZerosColors.fg3,
    noteStyle: TextStyle = ZerosType.small,
    /** For a card that is no more than its title and the [note]. */
    isFlat: Boolean = false,
    onClose: (() -> Unit)? = null,
    closeLabel: String = stringResource(R.string.chat_text_close),
    titleAlign: Alignment.Vertical = Alignment.Top,
    scroll: ScrollState = rememberScrollState(),
    /** Small things at the end of the title. */
    beside: (@Composable RowScope.() -> Unit)? = null,
    foot: (@Composable ColumnScope.() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit = {},
) {
    Column(modifier) {
        if (count > 1) NextLooksOut()
        OnItsWay(waiting.delivery is Delivery.Answering) { look ->
            AboveCard(
                key = waiting.ask.id to waiting.shownAt,
                modifier = look,
                announcement = title,
                scroll = scroll,
                foot =
                    foot?.let {
                        {
                            if (waiting.delivery is Delivery.NotDelivered) DidNotArrive()
                            it()
                        }
                    },
            ) {
                CardTitle(
                    title,
                    when {
                        isFlat -> Modifier.padding(bottom = 2.dp)
                        icon == null -> Modifier.padding(start = 2.dp)
                        else -> Modifier
                    },
                    icon,
                    note = note,
                    noteColor = noteColor,
                    noteStyle = noteStyle,
                    onClose = onClose,
                    closeLabel = closeLabel,
                    isFlat = isFlat,
                    align = titleAlign,
                ) {
                    if (count > 1) {
                        Text(
                            stringResource(R.string.above_ask_first_of, count),
                            Modifier.padding(top = 1.dp),
                            ZerosColors.fg3,
                            maxLines = 1,
                            style = ZerosType.note,
                        )
                    }
                    beside?.invoke(this)
                }
                content()
            }
        }
    }
}

/** The upper edge of the card behind. */
@Composable
private fun NextLooksOut() {
    val shape = RoundedCornerShape(topStart = 16.dp, topEnd = 16.dp)
    Box(
        Modifier
            .padding(
                horizontal = 12.dp,
            ).fillMaxWidth()
            .height(8.dp)
            .clipToBounds()
            .wrapContentHeight(Alignment.Top, unbounded = true),
    ) {
        Box(
            Modifier
                .fillMaxWidth()
                .requiredHeight(24.dp)
                .background(ZerosColors.bg3, shape)
                .border(1.dp, ZerosColors.composerBorder, shape),
        )
    }
}

@Composable
internal fun DidNotArrive() {
    Row(
        Modifier.padding(horizontal = 12.dp).semantics { liveRegion = LiveRegionMode.Assertive },
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        Box(Modifier.width(20.dp), Alignment.Center) {
            Icon(painterResource(R.drawable.ic_above_alert), null, Modifier.size(16.dp), ZerosColors.redText)
        }
        Text(stringResource(R.string.above_ask_not_delivered), color = ZerosColors.redText, style = ZerosType.small)
    }
}
