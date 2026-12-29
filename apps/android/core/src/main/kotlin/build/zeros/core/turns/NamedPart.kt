package build.zeros.core.turns

import build.zeros.core.composer.Pill
import build.zeros.core.composer.Words
import build.zeros.core.composer.place
import kotlinx.serialization.Serializable

/** A range in the displayed text, before long words are broken for Android. */
@Serializable
public data class NamedPart(
    val start: Int,
    val end: Int,
    val pill: Pill,
)

/** Select and copy always give the path, even if the label is only the last component. */
public val Asked.plain: String
    get() =
        if (names.isEmpty()) {
            text
        } else {
            buildString {
                var from = 0
                for (part in names) {
                    append(text, from, part.start)
                    val file = part.pill is Pill.File || part.pill is Pill.Folder
                    if (file) append(part.pill.place) else append(text, part.start, part.end)
                    from = part.end
                }
                append(text, from, text.length)
            }
        }

public val Asked.editable: Words
    get() {
        if (names.isEmpty() || names.size > Words.Marks.count() || text.any { it in Words.Marks }) return Words(text)
        val pills = mutableMapOf<Char, Pill>()
        val marked =
            buildString {
                var from = 0
                for (part in names) {
                    append(text, from, part.start)
                    val mark = Words.Marks.first + pills.size
                    pills[mark] = part.pill
                    append(mark)
                    from = part.end
                }
                append(text, from, text.length)
            }
        return Words(marked, pills)
    }
