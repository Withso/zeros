package build.zeros.composer.intake

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.roundToLong

/** A tiny picture of a film at one moment, one brightness for each pixel. */
internal class FilmLook(
    val at: Long,
    val brightness: IntArray,
)

/** When to look at a film for changes, in milliseconds: about every half second, and never more than 40 times. */
internal fun timesToLook(length: Long): List<Long> {
    if (length <= 0) return emptyList()
    val last = lastMoment(length)
    val count = min(MAX_LOOKS, max(2, (last / LOOK_EVERY).roundToInt() + 1))
    return List(count) { (last.toDouble() * it / (count - 1)).roundToLong() }
}

/**
 * The moments of a film that say the most, in their order, chosen as on the Mac (`video-key-frames.ts`): the first and
 * the last one, then the biggest changes to a picture that isn't there yet.
 */
internal fun pickMoments(
    length: Long,
    looks: List<FilmLook>,
): List<Long> {
    val picked = mutableListOf(0L)
    if (length <= 0) return picked
    val last = lastMoment(length)
    if (last >= MIN_GAP) picked += last
    val kept = looks.filter { it.at in picked }.mapTo(mutableListOf()) { it.brightness }
    val biggest = changes(looks).filter { it.amount >= MIN_CHANGE }.sortedByDescending { it.amount }
    for (change in biggest) {
        if (picked.size >= MAX_FILM_PICTURES) break
        val at = change.settled.at.coerceIn(0, last)
        val isNear = picked.any { abs(it - at) < MIN_GAP }
        val isKnown = kept.any { difference(it, change.settled.brightness) < MIN_CHANGE }
        if (isNear || isKnown) continue
        picked += at
        kept += change.settled.brightness
    }
    return picked.sorted()
}

/** From 0, the same, to 1. */
internal fun difference(
    one: IntArray,
    other: IntArray,
): Double {
    if (one.isEmpty() || one.size != other.size) return 0.0
    return one.indices.sumOf { abs(one[it] - other[it]) } / (one.size * WHITE)
}

private class Change(
    val settled: FilmLook,
    val amount: Double,
)

/** A picture that still moves shortly after it began to is one change, and the picture it comes to rest on counts. */
private fun changes(looks: List<FilmLook>): List<Change> =
    buildList {
        fun moves(index: Int) = difference(looks[index - 1].brightness, looks[index].brightness) >= MIN_CHANGE
        var index = 1
        while (index < looks.size) {
            if (moves(index)) {
                val before = looks[index - 1]
                while (index + 1 < looks.size && looks[index + 1].at - before.at <= SETTLES_IN &&
                    moves(index + 1)
                ) {
                    index++
                }
                add(Change(looks[index], difference(before.brightness, looks[index].brightness)))
            }
            index++
        }
    }

/** Shortly before the end, where every film still has a picture. */
private fun lastMoment(length: Long) = max(0, length - LAST_BEFORE_END)

internal const val MAX_FILM_PICTURES = 8
private const val MAX_LOOKS = 40
private const val LOOK_EVERY = 500.0
private const val LAST_BEFORE_END = 50L
private const val MIN_GAP = 400L
private const val MIN_CHANGE = .04
private const val SETTLES_IN = 1200L
private const val WHITE = 255.0
