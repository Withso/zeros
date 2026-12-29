package build.zeros.core.asks

import java.net.URI
import java.time.LocalDate
import java.time.format.DateTimeParseException

/** The server counts Unicode code points, and validates calendar days without a time zone. */
internal fun Form.Input.Text.accepts(words: String): Boolean {
    val length = words.codePointCount(0, words.length)
    if ((minLength != null && length < minLength) || (maxLength != null && length > maxLength)) return false
    return when (format) {
        "date" -> {
            calendarDay(words)
        }

        "time" -> {
            TIME.matches(words)
        }

        "date-time" -> {
            calendarDay(words.substringBefore('T')) && DATE_TIME.matches(words)
        }

        "email" -> {
            EMAIL.matches(words)
        }

        "uri" -> {
            try {
                val uri = URI(words)
                val authority = uri.rawAuthority?.substringAfterLast('@')?.substringAfterLast(']')
                val port = authority?.substringAfter(':', "").orEmpty()
                uri.isAbsolute && (port.isEmpty() || (port.all { it in '0'..'9' } && port.toIntOrNull() in 0..65535))
            } catch (_: java.net.URISyntaxException) {
                false
            }
        }

        else -> {
            true
        }
    }
}

private fun calendarDay(day: String): Boolean =
    try {
        day.length == 10 && LocalDate.parse(day).year >= 100
    } catch (_: DateTimeParseException) {
        false
    }

// A leap second is possible only with a date.
private const val HOUR = "(?:[01][0-9]|2[0-3])"
private const val MINUTE = "[0-5][0-9]"
private const val OFFSET = "(?:[.][0-9]+)?(?:Z|[+-]$HOUR:$MINUTE)"
private val TIME = Regex("$HOUR:$MINUTE:$MINUTE$OFFSET")
private val DATE_TIME = Regex("[0-9]{4}-[0-9]{2}-[0-9]{2}T$HOUR:$MINUTE:(?:$MINUTE|60)$OFFSET")
private val EMAIL = Regex("""[^\s@]+@[^\s@]+\.[^\s@]+""")

internal fun Form.Input.Number.accepts(words: String): Boolean {
    val value = words.toDoubleOrNull() ?: return false
    if (!value.isFinite()) return false
    if (whole && (value % 1 != 0.0 || kotlin.math.abs(value) > 9_007_199_254_740_991.0)) return false
    return (minimum == null || value >= minimum) && (maximum == null || value <= maximum)
}
