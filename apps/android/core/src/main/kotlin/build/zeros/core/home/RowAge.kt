package build.zeros.core.home

import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.temporal.ChronoUnit

public enum class AgeUnit { Now, Minutes, Hours, Days, Weeks, Months, Years }

/** How long ago a workspace was last active. From half a day on it counts calendar days, as people do. */
public data class RowAge(
    val unit: AgeUnit,
    val count: Int = 0,
) {
    public companion object {
        /** For a compact row: "3m", "5h", "64d", "2y". */
        public fun short(
            at: Instant,
            now: Instant,
            zone: ZoneId,
        ): RowAge =
            recent(at, now, zone) ?: days(at, now, zone).let {
                if (it < YEAR) RowAge(AgeUnit.Days, it) else RowAge(AgeUnit.Years, it / YEAR)
            }

        /** For a sentence: "5 hours ago", "Yesterday", "3 weeks ago". */
        public fun long(
            at: Instant,
            now: Instant,
            zone: ZoneId,
        ): RowAge =
            recent(at, now, zone) ?: days(at, now, zone).let {
                when {
                    it < 2 * WEEK -> RowAge(AgeUnit.Days, it)
                    it < 2 * MONTH -> RowAge(AgeUnit.Weeks, it / WEEK)
                    it < YEAR -> RowAge(AgeUnit.Months, it / MONTH)
                    else -> RowAge(AgeUnit.Years, it / YEAR)
                }
            }

        private fun recent(
            at: Instant,
            now: Instant,
            zone: ZoneId,
        ): RowAge? {
            val age = Duration.between(at, now)
            return when {
                age.toMinutes() < 1 -> RowAge(AgeUnit.Now)
                age.toHours() < 1 -> RowAge(AgeUnit.Minutes, age.toMinutes().toInt())
                age.toHours() < HALF_DAY || days(at, now, zone) < 1 -> RowAge(AgeUnit.Hours, age.toHours().toInt())
                else -> null
            }
        }

        private fun days(
            at: Instant,
            now: Instant,
            zone: ZoneId,
        ): Int = ChronoUnit.DAYS.between(at.atZone(zone).toLocalDate(), now.atZone(zone).toLocalDate()).toInt()

        private const val HALF_DAY = 12
        private const val WEEK = 7
        private const val MONTH = 30
        private const val YEAR = 365
    }
}
