package build.zeros.session.chat

import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ProvidableCompositionLocal
import androidx.compose.runtime.compositionLocalOf
import build.zeros.core.markdown.Block

/** A list that begins above a part or goes on below it, and what its entries there can't know by themselves. */
@Immutable
internal data class CutList(
    /** The entries of the part. */
    val here: Block.Items,
    /** The number of the very last entry. */
    val longest: Long?,
    val hasBoxes: Boolean,
)

/** The lists that are cut in the part that is drawn. */
internal val LocalCutLists: ProvidableCompositionLocal<List<CutList>> = compositionLocalOf { emptyList() }

internal val Block.Items.hasBoxes: Boolean get() = items.any { it.isDone != null }
