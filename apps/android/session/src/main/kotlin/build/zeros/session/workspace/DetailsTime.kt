package build.zeros.session.workspace

import android.icu.util.TimeZone
import android.icu.util.ULocale
import android.text.format.DateFormat
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import build.zeros.session.R
import kotlinx.coroutines.delay
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.util.Date
import android.icu.text.DateFormat as DateWords

/** "9 December", and the year too when it isn't this one. */
@Composable
@ReadOnlyComposable
internal fun longDay(
    at: Instant,
    clock: Clock,
): String = words(at, clock, if (at.day(clock).year == today(clock).year) "dMMMM" else "dMMMMy")

/** "9 Dec". */
@Composable
@ReadOnlyComposable
internal fun shortDay(
    at: Instant,
    clock: Clock,
): String = words(at, clock, if (at.day(clock).year == today(clock).year) "dMMM" else "dMMMy")

/** "9:02", or "9:02 AM" where the phone has it so. */
@Composable
@ReadOnlyComposable
internal fun timeOfDay(
    at: Instant,
    clock: Clock,
): String = words(at, clock, if (DateFormat.is24HourFormat(LocalContext.current)) "Hm" else "hm")

internal fun isToday(
    at: Instant,
    clock: Clock,
): Boolean = at.day(clock) == today(clock)

private fun Instant.day(clock: Clock): LocalDate = atZone(clock.zone).toLocalDate()

private fun today(clock: Clock): LocalDate = LocalDate.now(clock)

/** In the order and with the signs of the phone's language. */
@Composable
@ReadOnlyComposable
private fun words(
    at: Instant,
    clock: Clock,
    parts: String,
): String {
    val locale = ULocale.forLocale(LocalConfiguration.current.locales[0])
    val format = DateWords.getInstanceForSkeleton(parts, locale)
    format.timeZone = TimeZone.getTimeZone(clock.zone.id)
    return format.format(Date.from(at))
}

/** How long something took: "48s", "2m 04s", "1h 03m". */
@Composable
@ReadOnlyComposable
internal fun Duration.inWords(): String {
    val hours = toHours()
    val minutes = toMinutes() % MINUTES
    val seconds = seconds % SECONDS
    return when {
        hours > 0 -> stringResource(R.string.chat_hours, hours, minutes)
        minutes > 0 -> stringResource(R.string.chat_minutes, minutes, seconds)
        else -> stringResource(R.string.chat_seconds, seconds)
    }
}

/** How long something has been going on, as a clock that counts: "0:48". */
@Composable
internal fun counting(
    since: Instant,
    clock: Clock,
): String {
    val seconds by produceState(since.age(clock).seconds, since, clock) {
        while (true) {
            val age = since.age(clock)
            value = age.seconds
            delay(SECOND - age.toMillis() % SECOND)
        }
    }
    val locale = LocalConfiguration.current.locales[0]
    val hours = seconds / (MINUTES * SECONDS)
    val minutes = seconds / SECONDS % MINUTES
    return if (hours > 0) {
        String.format(locale, "%d:%02d:%02d", hours, minutes, seconds % SECONDS)
    } else {
        String.format(locale, "%d:%02d", minutes, seconds % SECONDS)
    }
}

/** The clock of the phone can be a little behind the one of the server. */
private fun Instant.age(clock: Clock): Duration = Duration.between(this, clock.instant()).coerceAtLeast(Duration.ZERO)

private const val MINUTES = 60
private const val SECONDS = 60
private const val SECOND = 1_000L
