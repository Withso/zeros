package build.zeros.core.home

import java.text.Normalizer

private val MARKS = Regex("\\p{Mn}+")

/** Without capitals and accents, so that "cafe" finds "Café". */
internal fun String.folded(): String = Normalizer.normalize(this, Normalizer.Form.NFD).replace(MARKS, "").lowercase()
