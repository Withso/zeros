package build.zeros.session.above

import android.text.format.DateFormat
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TimePicker
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.error
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import build.zeros.design.ZerosColors
import build.zeros.design.withShortWords
import build.zeros.session.R
import java.time.LocalDate
import java.time.LocalTime
import java.time.OffsetTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.util.Locale

@Composable
internal fun FormPicker(
    text: TextFieldState,
    date: Boolean,
    name: String,
    wrong: String?,
    required: Boolean,
    onPicked: () -> Unit,
) {
    var open by rememberSaveable(text) { mutableStateOf(false) }
    val value = text.text.toString()
    val requirement = formRequirement(required)
    val shown = if (value.isEmpty()) requirement else pickerLabel(value, date)
    FieldGround(
        modifier =
            Modifier.offOnItsWay().clip(PressShape).clickable(role = Role.Button) { open = true }.semantics {
                contentDescription = if (value.isEmpty()) name else "$name, $shown"
                stateDescription = requirement
                if (wrong != null) error(wrong)
            },
    ) {
        Text(
            shown.withShortWords(),
            Modifier.weight(1f),
            if (value.isEmpty()) ZerosColors.border4 else ZerosColors.fg1,
            style = AboveType.value,
        )
        val icon = if (date) R.drawable.ic_above_calendar else R.drawable.ic_above_clock
        Icon(painterResource(icon), null, Modifier.size(16.dp), ZerosColors.fg3)
    }
    if (!open) return
    val close = { open = false }
    val choose = { picked: String ->
        text.setTextAndPlaceCursorAtEnd(picked)
        onPicked()
        close()
    }
    val dismiss: @Composable () -> Unit = {
        if (!required && value.isNotEmpty()) {
            TextButton(onClick = { choose("") }) { Text(stringResource(R.string.above_form_leave_empty)) }
        }
        TextButton(onClick = close) { Text(stringResource(android.R.string.cancel)) }
    }
    if (date) Calendar(value, choose, close, dismiss) else Clock(value, choose, close, dismiss)
}

@Composable
private fun pickerLabel(
    value: String,
    date: Boolean,
): String {
    val locale = LocalConfiguration.current.locales[0]
    val pattern =
        when {
            date -> "yMMMd"
            DateFormat.is24HourFormat(LocalContext.current) -> "Hm"
            else -> "hm"
        }
    val offset = if (date) null else OffsetTime.now().offset
    return remember(value, locale, pattern, offset) {
        val format = DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(locale, pattern), locale)
        try {
            if (date) {
                LocalDate.parse(value).format(format)
            } else {
                val time = OffsetTime.parse(value)
                val suffix =
                    when (time.offset) {
                        offset -> ""
                        ZoneOffset.UTC -> " +00:00"
                        else -> " ${time.offset.id}"
                    }
                time.format(format) + suffix
            }
        } catch (_: DateTimeParseException) {
            value
        }
    }
}

/** Material counts milliseconds from midnight UTC. A calendar day never goes through the phone's zone. */
private const val DAY = 86_400_000L

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Calendar(
    value: String,
    choose: (String) -> Unit,
    close: () -> Unit,
    content: @Composable () -> Unit,
) {
    val day =
        remember(value) {
            try {
                LocalDate.parse(value).takeIf { it.year in 100..9999 }?.toEpochDay()
            } catch (_: DateTimeParseException) {
                null
            }
        }
    val picker = rememberDatePickerState(initialSelectedDateMillis = day?.times(DAY), yearRange = 100..9999)
    DatePickerDialog(
        onDismissRequest = close,
        dismissButton = content,
        confirmButton = {
            val selected = picker.selectedDateMillis
            TextButton(enabled = selected != null, onClick = {
                selected?.let { choose(LocalDate.ofEpochDay(it / DAY).toString()) }
            }) { Text(stringResource(android.R.string.ok)) }
        },
    ) { DatePicker(picker) }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Clock(
    value: String,
    choose: (String) -> Unit,
    close: () -> Unit,
    content: @Composable () -> Unit,
) {
    val initial =
        remember(value) {
            try {
                LocalTime.parse(value.take(5))
            } catch (_: DateTimeParseException) {
                LocalTime.now()
            }
        }
    val picker = rememberTimePickerState(initial.hour, initial.minute)
    AlertDialog(
        onDismissRequest = close,
        dismissButton = content,
        text = { TimePicker(picker) },
        confirmButton = {
            TextButton(onClick = {
                choose(clockValue(value, picker.hour, picker.minute, OffsetTime.now().offset.id))
            }) { Text(stringResource(android.R.string.ok)) }
        },
    )
}

/** The clock edits only hours and minutes. Keep even a fractional second or a written +00:00. */
internal fun clockValue(
    value: String,
    hour: Int,
    minute: Int,
    offset: String,
): String {
    val time = String.format(Locale.ROOT, "%02d:%02d", hour, minute)
    val rest = value.drop(5).takeIf { it.startsWith(":") } ?: ":00$offset"
    return time + rest
}
