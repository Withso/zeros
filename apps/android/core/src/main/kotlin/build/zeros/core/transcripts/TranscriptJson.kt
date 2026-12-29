package build.zeros.core.transcripts

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import java.math.BigDecimal
import java.math.MathContext
import kotlin.math.abs

private val NOTHING = JsonObject(emptyMap())

/** The fields of an object. None for anything else. */
internal val JsonElement?.fields: JsonObject get() = this as? JsonObject ?: NOTHING

/** Null for a field that is missing or null, which means the same almost everywhere. */
internal fun JsonObject.valueOf(name: String): JsonElement? = this[name].takeUnless { it is JsonNull }

internal val JsonElement?.asText: String? get() = (this as? JsonPrimitive)?.takeIf { it.isString }?.content

internal val JsonElement?.asNumber: Double?
    get() = (this as? JsonPrimitive)?.takeUnless { it.isString }?.doubleOrNull?.takeIf { it.isFinite() }

internal fun JsonObject.textOf(name: String): String? = this[name].asText

/** Like [textOf], but anything that isn't a text counts as an unknown name instead of none. The Mac doesn't check these. */
internal fun JsonObject.nameOf(name: String): String? = valueOf(name)?.let { it.asText ?: it.toString() }

/** The Mac takes anything for yes that isn't false, empty or 0. */
internal fun JsonObject.isYes(name: String): Boolean {
    val value = valueOf(name) as? JsonPrimitive ?: return name in this && this[name] !is JsonNull
    return if (value.isString) value.content.isNotEmpty() else value.booleanOrNull ?: (value.asNumber != 0.0)
}

/** As the Mac writes JSON for a person: two spaces for each level, and numbers in their shortest form. */
internal fun JsonElement.toReadableJson(): String = StringBuilder().also { it.appendJson(this, "\n") }.toString()

private fun StringBuilder.appendJson(
    value: JsonElement,
    line: String,
) {
    when (value) {
        is JsonObject -> {
            appendAll('{', '}', value.inOrder(), line) { (name, item), inner ->
                appendQuoted(name)
                append(": ")
                appendJson(item, inner)
            }
        }

        is JsonArray -> {
            appendAll('[', ']', value, line) { item, inner -> appendJson(item, inner) }
        }

        is JsonPrimitive -> {
            if (value.isString) appendQuoted(value.content) else append(value.toPlainText())
        }
    }
}

private fun <T> StringBuilder.appendAll(
    open: Char,
    close: Char,
    items: Collection<T>,
    line: String,
    item: (T, String) -> Unit,
) {
    append(open)
    val inner = "$line  "
    items.forEachIndexed { index, value ->
        if (index > 0) append(',')
        append(inner)
        item(value, inner)
    }
    if (items.isNotEmpty()) append(line)
    append(close)
}

/** JavaScript puts names that are whole numbers first, by their size. */
private fun JsonObject.inOrder(): List<Pair<String, JsonElement>> {
    val (numbers, names) = toList().partition { (name, _) -> name.isIndex }
    return numbers.sortedBy { (name, _) -> name.toLong() } + names
}

private val String.isIndex: Boolean
    get() =
        length in 1..MOST_INDEX_DIGITS &&
            all { it in '0'..'9' } &&
            (length == 1 || first() != '0') &&
            toLong() < UInt.MAX_VALUE.toLong()

private fun StringBuilder.appendQuoted(text: String) {
    append('"')
    text.forEachIndexed { index, char ->
        when (char) {
            '"' -> append("\\\"")
            '\\' -> append("\\\\")
            '\b' -> append("\\b")
            '\t' -> append("\\t")
            '\n' -> append("\\n")
            '\u000C' -> append("\\f")
            '\r' -> append("\\r")
            else -> if (char < ' ' || text.isHalfAt(index)) appendCode(char) else append(char)
        }
    }
    append('"')
}

private fun StringBuilder.appendCode(char: Char) {
    append("\\u").append(char.code.toString(radix = 16).padStart(length = 4, padChar = '0'))
}

/** Half of a character that takes two, without its other half. */
private fun String.isHalfAt(index: Int): Boolean {
    val char = this[index]
    return when {
        char.isHighSurrogate() -> getOrNull(index + 1)?.isLowSurrogate() != true
        char.isLowSurrogate() -> getOrNull(index - 1)?.isHighSurrogate() != true
        else -> false
    }
}

/** A number, true or false as JavaScript writes it. */
internal fun JsonPrimitive.toPlainText(): String {
    if (PLAIN_NUMBER.matches(content)) return content
    val number = content.toDoubleOrNull() ?: return content
    return when {
        number == 0.0 -> "0"
        !number.isFinite() -> "null"
        number < 0 -> "-${positiveText(-number)}"
        else -> positiveText(number)
    }
}

private fun positiveText(number: Double): String {
    val exact = BigDecimal(number)
    val shortest =
        (1..MOST_DIGITS)
            .firstNotNullOf { digits ->
                exact.round(MathContext(digits)).takeIf { it.toDouble() == number || digits == MOST_DIGITS }
            }.stripTrailingZeros()
    val digits = shortest.unscaledValue().toString()
    // The point stands behind this many digits.
    val point = digits.length - shortest.scale()
    return when {
        point in digits.length..PLAIN_UP_TO -> digits.padEnd(point, '0')
        point in 1..PLAIN_UP_TO -> "${digits.take(point)}.${digits.drop(point)}"
        point in PLAIN_FROM..0 -> "0.${"0".repeat(-point)}$digits"
        else -> scientific(digits, point - 1)
    }
}

private fun scientific(
    digits: String,
    exponent: Int,
): String {
    val fraction = if (digits.length > 1) ".${digits.drop(1)}" else ""
    return "${digits.first()}$fraction" + "e" + (if (exponent < 0) "-" else "+") + abs(exponent)
}

/** Already in its shortest form, as nearly every number is. */
private val PLAIN_NUMBER = Regex("""-?(?:[1-9][0-9]{0,14}|(?:0|[1-9][0-9]{0,6})\.[0-9]{0,5}[1-9])|0""")
private const val MOST_INDEX_DIGITS = 10
private const val MOST_DIGITS = 17
private const val PLAIN_UP_TO = 21
private const val PLAIN_FROM = -5
