package build.zeros.session.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.core.turns.Helper
import build.zeros.core.turns.Step
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.ZerosWorkingMark
import build.zeros.session.R
import build.zeros.design.R as DesignR

/** Helper agents that were sent out together. One alone needs no heading. A tap opens a helper on its own page. */
@Composable
public fun HelperCard(
    helpers: List<Helper>,
    onOpen: (String) -> Unit,
    modifier: Modifier = Modifier,
    now: () -> Long = System::currentTimeMillis,
) {
    val shape = RoundedCornerShape(16.dp)
    Column(
        modifier
            .fillMaxWidth()
            .clip(shape)
            .background(ZerosColors.bg3)
            .border(1.dp, ZerosColors.border2, shape)
            .padding(1.dp),
    ) {
        if (helpers.size > 1) {
            HelpersHeading(helpers)
            Box(Modifier.fillMaxWidth().height(1.dp).background(ZerosColors.border2))
        }
        helpers.forEachIndexed { index, helper ->
            key(helper.id) {
                if (index > 0) HelperLine()
                HelperRow(helper, now) { onOpen(helper.id) }
            }
        }
    }
}

@Composable
private fun HelpersHeading(helpers: List<Helper>) {
    FlowRow(
        Modifier
            .semantics(mergeDescendants = true) { heading() }
            .fillMaxWidth()
            .heightIn(min = 44.dp)
            .wrapContentHeight()
            .padding(horizontal = 14.dp, vertical = 6.dp),
        Arrangement.SpaceBetween,
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            pluralStringResource(R.plurals.chat_helpers, helpers.size, helpers.size),
            Modifier.padding(end = 12.dp),
            ZerosColors.fg1,
            fontWeight = FontWeight.Medium,
            style = ZerosType.text,
        )
        Text(helpers.counts, color = ZerosColors.fg3, style = SheetType.under)
    }
}

/** "1 done, 2 work, 1 failed". */
private val List<Helper>.counts: String
    @Composable
    get() {
        val words =
            listOf(
                Step.State.Done to R.plurals.chat_helpers_done,
                Step.State.Running to R.plurals.chat_helpers_working,
                Step.State.Failed to R.plurals.chat_helpers_failed,
                Step.State.Stopped to R.plurals.chat_helpers_stopped,
            )
        return words
            .mapNotNull { (state, plural) ->
                val count = count { it.state == state }
                if (count == 0) null else pluralStringResource(plural, count, count)
            }.joinToString()
    }

/** Between two rows, from where their names begin. */
@Composable
private fun HelperLine() {
    Box(
        Modifier
            .padding(start = 44.dp, end = 14.dp)
            .fillMaxWidth()
            .height(1.dp)
            .background(ZerosColors.border2),
    )
}

@Composable
internal fun HelperRow(
    helper: Helper,
    now: () -> Long,
    onOpen: () -> Unit,
) {
    val isLarge = isLargeText()
    val state = stringResource(helper.state.word)
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onOpen)
            .semantics { stateDescription = state }
            .heightIn(min = 56.dp)
            .padding(start = 14.dp, top = 6.dp, end = 12.dp, bottom = 6.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        HelperSign(helper)
        Column(Modifier.weight(1f)) {
            Text(
                helper.name,
                color = ZerosColors.fg1,
                overflow = TextOverflow.Ellipsis,
                maxLines = nameLines(),
                style = SheetType.name,
            )
            Text(
                helper.words,
                color = if (helper.state == Step.State.Failed) ZerosColors.redText else ZerosColors.fg3,
                overflow = TextOverflow.Ellipsis,
                // What it reported can be long, and its page has all of it.
                maxLines = if (isLarge) 3 else 1,
                style = SheetType.under,
            )
            if (isLarge) HelperTime(helper, now)
        }
        if (!isLarge) HelperTime(helper, now)
        Icon(painterResource(DesignR.drawable.ic_chevron_right), null, Modifier.size(16.dp), ZerosColors.fg3)
    }
}

@Composable
private fun HelperSign(helper: Helper) {
    Box(Modifier.width(18.dp), Alignment.Center) {
        when (helper.state) {
            Step.State.Running -> {
                ZerosWorkingMark(helper.id)
            }

            Step.State.Done -> {
                Icon(painterResource(DesignR.drawable.ic_check), null, SIGN, ZerosColors.fg2)
            }

            Step.State.Failed -> {
                Icon(painterResource(DesignR.drawable.ic_clear), null, SIGN, ZerosColors.redText)
            }

            Step.State.Stopped -> {
                Icon(painterResource(DesignR.drawable.ic_clear), null, SIGN, ZerosColors.fg2)
            }
        }
    }
}

/** What it does or what it reported. Its state stands there if the server said neither. */
private val Helper.words: String
    @Composable
    get() =
        when (val line = line) {
            is Helper.Line.Doing -> {
                LocalResources.current.words(line.now)
                    ?: stringResource(R.string.chat_helper_writing)
            }

            is Helper.Line.Said -> {
                line.text
            }

            null -> {
                stringResource(state.word)
            }
        }

private val Step.State.word: Int
    get() =
        when (this) {
            Step.State.Running -> R.string.chat_helper_working
            Step.State.Done -> R.string.chat_done
            Step.State.Failed -> R.string.chat_failed
            Step.State.Stopped -> R.string.chat_stopped
        }

@Composable
private fun HelperTime(
    helper: Helper,
    now: () -> Long,
) {
    // Something that ended without a known end has no time.
    if (helper.state != Step.State.Running && helper.endedAt == null) return
    val end = if (helper.state == Step.State.Running) null else helper.endedAt
    ElapsedTime(helper.startedAt, end, now, SheetType.result)
}

private val SIGN = Modifier.size(17.dp)

/** The width that a row on a large screen can have and still be read. */
internal val READABLE: Dp = 640.dp
