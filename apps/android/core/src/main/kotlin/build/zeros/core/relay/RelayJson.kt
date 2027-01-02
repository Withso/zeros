package build.zeros.core.relay

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.util.Base64

internal const val MAX_INTEGER = 9007199254740991L

internal fun encoded(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

internal fun decoded(
    value: String,
    size: Int,
): ByteArray =
    checkedRelay {
        check(value.length == (size * 4 + 2) / 3)
        Base64.getUrlDecoder().decode(value).also { check(it.size == size && encoded(it) == value) }
    }

internal fun parseObject(
    bytes: ByteArray,
    limit: Int = 32726,
): JsonObject =
    checkedRelay {
        check(bytes.size in 1..limit)
        Json.parseToJsonElement(bytes.decodeToString(throwOnInvalidSequence = true)).jsonObject
    }

internal fun JsonObject.fields(vararg names: String) {
    check(keys == names.toSet())
}

internal fun JsonObject.text(name: String): String = getValue(name).jsonPrimitive.also { check(it.isString) }.content

internal fun JsonObject.number(name: String): Long {
    val value = getValue(name).jsonPrimitive
    check(!value.isString)
    val n = value.content.toLong()
    check(n in 0..MAX_INTEGER && n.toString() == value.content)
    return n
}

private val uuid =
    Regex(
        "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|0{8}-0{4}-0{4}-0{4}-0{12}|f{8}-f{4}-f{4}-f{4}-f{12}",
    )

internal fun identifier(value: String): String = value.also { check(uuid.matches(it)) }

// JSON.stringify enumerates array-index keys before the other sorted properties.
private fun index(key: String): Long =
    key.toLongOrNull()?.takeIf { it in 0..4294967294L && it.toString() == key } ?: Long.MAX_VALUE

private val order = compareBy<String> { index(it) }.thenBy { it }

private fun sorted(value: JsonElement): JsonElement =
    when (value) {
        is JsonObject -> JsonObject(value.toSortedMap(order).mapValues { sorted(it.value) })
        is JsonArray -> JsonArray(value.map(::sorted))
        else -> value
    }

internal fun canonical(value: JsonElement): ByteArray = sorted(value).toString().encodeToByteArray()

internal fun domain(name: String): ByteArray = "zeros.remote.v4/$name\u0000".encodeToByteArray()

internal fun signed(
    name: String,
    body: JsonElement = JsonNull,
    transcript: ByteArray = ByteArray(0),
): ByteArray = domain(name) + transcript + canonical(body)
