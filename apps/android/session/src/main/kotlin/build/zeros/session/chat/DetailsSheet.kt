package build.zeros.session.chat

import android.icu.text.NumberFormat
import android.icu.util.Currency
import android.text.format.DateFormat
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.turns.Details
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosSmallSheet
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale

/** The small print of an answer, as a sheet over the chat. What the server didn't say has no row. */
@Composable
public fun DetailsSheet(
    /** Null closes the sheet. */
    details: Details?,
    onClose: () -> Unit,
    now: () -> Long = System::currentTimeMillis,
) {
    ZerosSmallSheet(details, { getString(R.string.chat_details) }, onClose) { shown ->
        DetailsRows(shown, Instant.ofEpochMilli(now()).atZone(ZoneId.systemDefault()))
    }
}

@Composable
private fun DetailsRows(
    details: Details,
    now: ZonedDateTime,
) {
    val parts =
        listOf(
            listOf(
                R.string.chat_details_finished to finished(details.finishedAt, now),
                R.string.chat_details_worked_for to duration(details.workedFor),
                R.string.chat_details_model to details.model,
                R.string.chat_details_effort to details.effort?.replaceFirstChar(Char::uppercaseChar),
            ),
            listOf(
                R.string.chat_details_read to tokens(details.read),
                R.string.chat_details_read_from_memory to tokens(details.readFromMemory),
                R.string.chat_details_written to tokens(details.written),
            ),
            listOf(R.string.chat_details_cost to cost(details)),
        ).map { rows -> rows.filterNot { it.second.isNullOrBlank() } }.filter { it.isNotEmpty() }
    Column(
        Modifier.verticalScroll(rememberScrollState()).padding(start = 16.dp, top = 3.dp, end = 16.dp, bottom = 10.dp),
    ) {
        parts.forEachIndexed { index, rows ->
            if (index > 0) {
                Box(
                    Modifier
                        .padding(vertical = 6.dp)
                        .fillMaxWidth()
                        .height(1.dp)
                        .background(ZerosColors.border2),
                )
            }
            for ((name, value) in rows) DetailsRow(stringResource(name), value.orEmpty())
        }
    }
}

/** With large text the value goes below its name. */
@Composable
private fun DetailsRow(
    name: String,
    value: String,
) {
    val style = ZerosType.text.copy(lineHeight = 22.sp)
    FlowRow(
        Modifier
            .semantics(mergeDescendants = true) {}
            .fillMaxWidth()
            .heightIn(min = 40.dp)
            .wrapContentHeight()
            .padding(vertical = 4.dp),
        Arrangement.SpaceBetween,
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        Text(name, Modifier.padding(end = 12.dp), ZerosColors.fg2, style = style)
        Text(value.withShortWords(), color = ZerosColors.fg1, style = style.withEvenDigits)
    }
}

/** "Today, 9:20", in the way the phone writes a time. */
@Composable
private fun finished(
    at: Long,
    now: ZonedDateTime,
): String? {
    if (at <= 0) return null
    val then = Instant.ofEpochMilli(at).atZone(now.zone)
    val locale = LocalConfiguration.current.locales[0]

    fun format(skeleton: String) =
        DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(locale, skeleton), locale).format(then)
    val time = format(if (DateFormat.is24HourFormat(LocalContext.current)) "Hm" else "hm")
    val day = then.toLocalDate()
    val today = now.toLocalDate()
    return when {
        day == today -> stringResource(R.string.chat_details_today, time)
        day == today.minusDays(1) -> stringResource(R.string.chat_details_yesterday, time)
        else -> stringResource(R.string.chat_details_day, format(if (day.year == today.year) "dMMM" else "dMMMy"), time)
    }
}

@Composable
private fun tokens(count: Long?): String? {
    if (count == null || count < 0) return null
    val number = NumberFormat.getIntegerInstance(LocalConfiguration.current.locales[0]).format(count)
    val quantity = count.coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
    return pluralStringResource(R.plurals.chat_details_tokens, quantity, number)
}

@Composable
private fun cost(details: Details): String? {
    val cost = details.cost ?: return null
    if (!cost.isFinite() || cost < 0) return null
    val text = dollars(cost, LocalConfiguration.current.locales[0])
    return if (details.isCostEstimated) stringResource(R.string.chat_details_about, text) else text
}

/** In cents, and exact enough that a small cost doesn't look like none. */
private fun dollars(
    cost: Double,
    locale: Locale,
): String =
    NumberFormat
        .getCurrencyInstance(locale)
        .apply {
            currency = Currency.getInstance("USD")
            maximumFractionDigits = if (cost < CENT) 4 else 2
        }.format(cost)

private const val CENT = .01
