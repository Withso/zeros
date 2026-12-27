package build.zeros.composer.share

import build.zeros.core.composer.EditedWords
import build.zeros.core.composer.Words

/** With what another app shared behind them, on a line of its own unless there is a gap for it already. */
internal fun Words.followedBy(shared: String): Words = followedBy(Words(shared))

internal fun Words.followedBy(others: Words): Words {
    val gap = if (isBlank || text.last().isWhitespace()) "" else "\n"
    val start = EditedWords(this, text.length).insert(gap)
    return start.insert(others).words
}
