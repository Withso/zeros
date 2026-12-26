package build.zeros.home

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import kotlin.math.abs

/**
 * Keeps what is read on screen where it is when the order of the [keys] changes. By itself a list follows its first row on
 * screen, also when it was that one that moved far away. A list that is at its start stays there.
 */
@Composable
internal fun KeepPlace(
    list: LazyListState,
    keys: List<String>,
) {
    DisposableEffect(list, keys) {
        list.keepPlace(keys)
        onDispose {}
    }
}

private fun LazyListState.keepPlace(keys: List<String>) {
    if (firstVisibleItemIndex == 0) {
        if (!isScrollInProgress) requestScrollToItem(0, firstVisibleItemScrollOffset)
        return
    }
    val visible = layoutInfo.visibleItemsInfo
    val places = keys.withIndex().associate { (index, key) -> key to index }
    val (anchor, place) =
        visible
            .mapNotNull { item -> places[item.key]?.let { item to it } }
            .minByOrNull { (item, place) -> abs(place - item.index) } ?: return
    if (anchor.key != visible.first().key) requestScrollToItem(place, -anchor.offset)
}
