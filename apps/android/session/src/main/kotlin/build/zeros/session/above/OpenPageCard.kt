package build.zeros.session.above

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.Pick
import build.zeros.core.asks.Question
import build.zeros.core.asks.WaitingAsk
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import java.net.URI
import java.net.URISyntaxException

/**
 * A question whose only answer is a page to open, such as a sign-in. All of the address stands there before anything
 * opens. It shows nothing for a question where [opensPage] is false.
 */
@Composable
public fun OpenPageCard(
    waiting: WaitingAsk,
    /** How many wait with it. */
    count: Int,
    /** Opens the address. The answer goes out with it. */
    onOpen: (String) -> Unit,
    onAnswer: (Answer) -> Unit,
    /** Sends the answer that didn't arrive once more. */
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val question = waiting.ask as? Question ?: return
    val page = question.page ?: return
    val unsent = (waiting.delivery as? Delivery.NotDelivered)?.answer
    val again = stringResource(R.string.chat_try_again)
    AskCard(
        waiting = waiting,
        count = count,
        icon = R.drawable.ic_above_globe,
        title = question.pageTitle(),
        modifier = modifier,
        foot = {
            StillGuard(unsent) {
                TwoButtons(
                    first = {
                        if (unsent == null || unsent is Answer.Picks) {
                            val no = if (question.canDecline) Answer.Decline else Answer.Dismiss
                            QuietButton(stringResource(R.string.above_page_not_now), { onAnswer(no) }, it)
                        } else {
                            QuietButton(again, onRetry, it)
                        }
                    },
                    second = {
                        if (unsent is Answer.Picks) {
                            MainButton(again, onRetry, it)
                        } else {
                            MainButton(
                                text = stringResource(R.string.chat_text_open_picture),
                                onClick = {
                                    onOpen(page.link)
                                    onAnswer(page.answer)
                                },
                                modifier = it,
                                icon = R.drawable.ic_above_external,
                            )
                        }
                    },
                )
            }
        },
    ) {
        Address(page)
        if (unsent == null) {
            Text(
                stringResource(R.string.above_page_note),
                Modifier.padding(horizontal = 12.dp),
                ZerosColors.fg2,
                style = ZerosType.small,
            )
        }
    }
}

/** For a question that [opensPage]. */
@Composable
internal fun Question.pageTitle(): String {
    val name = items.first().header ?: return stringResource(R.string.above_trouble_tool_unknown)
    return stringResource(R.string.above_trouble_tool, name)
}

/** Whether this is for an [OpenPageCard]. Only a page with a secure address and a plain host is ever opened. */
public val Question.opensPage: Boolean get() = page != null

/** Whose page it is stands out, for the rest of an address can be made to look like another's. */
@Composable
private fun Address(page: Page) {
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(ZerosColors.bg1)
            .padding(horizontal = 12.dp, vertical = 9.dp),
        Arrangement.spacedBy(8.dp),
    ) {
        Box(Modifier.height(with(LocalDensity.current) { 20.sp.toDp() }), Alignment.Center) {
            Icon(painterResource(R.drawable.ic_above_lock), null, Modifier.size(14.dp), ZerosColors.fg3)
        }
        Text(
            buildAnnotatedString {
                withStyle(SpanStyle(ZerosColors.fg1)) { append(page.host.withShortWords()) }
                append(page.rest.withShortWords())
            },
            color = ZerosColors.fg3,
            style = ZerosType.small,
        )
    }
}

private class Page(
    val link: String,
    val host: String,
    val rest: String,
    val answer: Answer.Picks,
)

private val Question.page: Page?
    get() {
        val item = items.singleOrNull() ?: return null
        val option = item.options.singleOrNull() ?: return null
        val link = option.link ?: return null
        val address =
            try {
                URI(link)
            } catch (_: URISyntaxException) {
                return null
            }
        val host = address.host
        if (address.scheme != "https" || host == null || address.rawUserInfo != null) return null
        val rest = link.removePrefix("https://").removePrefix(host)
        return Page(link, host, if (rest == "/") "" else rest, Answer.Picks(mapOf(item.id to Pick(setOf(option.id)))))
    }
