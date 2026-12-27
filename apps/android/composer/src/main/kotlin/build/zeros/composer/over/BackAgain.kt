package build.zeros.composer.over

import android.content.Context
import android.text.format.DateFormat
import build.zeros.composer.R
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit

/** "Back at 4:00 PM" within a day, "Back on Monday" within a week. Null when that moment is over. */
internal fun Context.backAgain(
    moment: Instant,
    clock: Clock,
): String? {
    val now = clock.instant()
    if (!moment.isAfter(now)) return null
    val there = moment.atZone(clock.zone)
    val days = ChronoUnit.DAYS.between(now.atZone(clock.zone).toLocalDate(), there.toLocalDate())
    val (words, skeleton) =
        when {
            Duration.between(now, moment) < Duration.ofDays(1) -> {
                R.string.composer_context_back_at to if (DateFormat.is24HourFormat(this)) "Hm" else "hm"
            }

            // The same day of the next week would read like today.
            days < DAYS_OF_WEEK -> {
                R.string.composer_context_back_on to "EEEE"
            }

            else -> {
                R.string.composer_context_back_on to "dMMMM"
            }
        }
    val locale = resources.configuration.locales[0]
    val pattern = DateFormat.getBestDateTimePattern(locale, skeleton)
    return getString(words, there.format(DateTimeFormatter.ofPattern(pattern, locale)))
}

private const val DAYS_OF_WEEK = 7
