package build.zeros.session.above

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.Plan
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosType
import build.zeros.session.R
import build.zeros.design.R as DesignR

/** A [plan] alone on the screen, with the same two answers as its card. Back leaves it waiting. */
@Composable
public fun PlanScreen(
    plan: Plan,
    delivery: Delivery,
    /** What stands in the message field of the session. It goes along with the answer. */
    words: String,
    onBack: () -> Unit,
    onCopy: () -> Unit,
    onAnswer: (Answer) -> Unit,
    /** Sends the answer that didn't arrive once more. */
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
    /** The name of the session. */
    session: String? = null,
    /** Draws the Markdown as high as it is. The screen scrolls it. */
    body: @Composable (markdown: String, Modifier) -> Unit,
) {
    val menu = remember { AboveMenu() }
    Box(modifier) {
        PlanPage(
            session = session,
            onBack = onBack,
            onCopy = onCopy,
            modifier = if (menu.isOpen) Modifier.clearAndSetSemantics {} else Modifier,
            body = { body(plan.text, it) },
        ) {
            HorizontalDivider(color = ZerosColors.border1)
            val isOnItsWay = delivery is Delivery.Answering
            Column(
                Modifier
                    .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom))
                    .widthIn(max = READABLE)
                    .fillMaxWidth()
                    .then(
                        if (isOnItsWay) {
                            Modifier.alpha(ON_ITS_WAY).ignoresTaps().semantics { disabled() }
                        } else {
                            Modifier
                        },
                    ).padding(start = 12.dp, top = 8.dp, end = 12.dp, bottom = 4.dp),
                Arrangement.spacedBy(10.dp),
            ) {
                if (delivery is Delivery.NotDelivered) DidNotArrive()
                PlanButtons(plan, delivery, words, onAnswer, onRetry, menu)
            }
        }
        AboveMenuLayer(menu)
    }
}

/** A plan that the person approved or rejected before. */
@Composable
internal fun DecidedPlanScreen(
    /** The name of the session. */
    session: String,
    onBack: () -> Unit,
    onCopy: () -> Unit,
    /** Draws the plan as high as it is. The screen scrolls it. */
    body: @Composable (Modifier) -> Unit,
): Unit = PlanPage(session, onBack, onCopy, body = { body(it.windowInsetsPadding(WindowInsets.navigationBars)) })

@Composable
private fun PlanPage(
    session: String?,
    onBack: () -> Unit,
    onCopy: () -> Unit,
    modifier: Modifier = Modifier,
    body: @Composable (Modifier) -> Unit,
    buttons: @Composable ColumnScope.() -> Unit = {},
) {
    val sides = WindowInsets.systemBars.union(WindowInsets.displayCutout).only(WindowInsetsSides.Horizontal)
    Column(
        modifier.fillMaxSize().background(ZerosColors.bg1).windowInsetsPadding(sides),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        PlanBar(session, onBack, onCopy)
        Box(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()), Alignment.TopCenter) {
            val place = Modifier.widthIn(max = READABLE).fillMaxWidth()
            body(place.padding(start = 16.dp, top = 4.dp, end = 16.dp, bottom = 12.dp))
        }
        buttons()
    }
}

@Composable
private fun PlanBar(
    session: String?,
    onBack: () -> Unit,
    onCopy: () -> Unit,
) {
    Row(
        Modifier
            .statusBarsPadding()
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        ZerosIconButton(DesignR.drawable.ic_back, stringResource(R.string.session_back), onBack)
        Column(Modifier.weight(1f).padding(start = 2.dp).semantics(mergeDescendants = true) { heading() }) {
            Text(stringResource(R.string.chat_mode_plan), color = ZerosColors.fg1, style = ZerosType.barTitle)
            if (session != null) {
                Text(
                    session,
                    color = ZerosColors.fg3,
                    overflow = TextOverflow.Ellipsis,
                    maxLines = 1,
                    style = ZerosType.note,
                )
            }
        }
        ZerosIconButton(R.drawable.ic_above_copy, stringResource(R.string.above_plan_copy), onCopy, size = 19.dp)
    }
}

/** On a tablet a line that goes from one edge to the other is hard to read. */
private val READABLE = 640.dp
