package build.zeros.core.turns

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlin.math.abs

// Saved data comes from many programs. A field of the wrong type is as good as none.

internal val JsonElement?.fields: JsonObject? get() = this as? JsonObject

internal val JsonElement?.elements: List<JsonElement>? get() = this as? JsonArray

internal val JsonElement?.string: String? get() = (this as? JsonPrimitive)?.takeIf { it.isString }?.content

internal val JsonElement?.number: Double?
    get() =
        (this as? JsonPrimitive)
            ?.takeUnless { it.isString }
            ?.content
            ?.toDoubleOrNull()
            ?.takeIf { it.isFinite() }

/** Null for a number that no place, count or time can have. */
internal val JsonElement?.whole: Long? get() = number?.takeIf { abs(it) < LARGEST_WHOLE }?.toLong()

/** Null for a number with a fraction, which is no code and no place in a file. */
internal val JsonElement?.int: Int?
    get() = number?.takeIf { it % 1.0 == 0.0 && abs(it) <= Int.MAX_VALUE }?.toInt()

internal val JsonElement?.flag: Boolean?
    get() = (this as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull

/** The first of [keys] that has words in it. */
internal fun JsonObject.words(vararg keys: String): String? =
    keys.firstNotNullOfOrNull { key -> this[key].string?.takeIf { it.isNotBlank() } }

/** Up to this one, every whole number is exact in JSON. */
private const val LARGEST_WHOLE = 9_007_199_254_740_992.0
