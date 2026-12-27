package build.zeros.session.chat

import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** The spaces of a chat from one thing to the next. */
internal enum class Gap {
    None,
    Normal,

    /** The two buttons at the end of a turn bring a part of the space with them. */
    BeforeEnd,
    AfterEnd,

    /** Inside an answer: between its blocks, and between the entries of a list. */
    Blocks,
    Entries,
    TickedEntries,
}

@Composable
internal fun gap(gap: Gap): Dp =
    when (gap) {
        Gap.None -> 0.dp
        Gap.Normal -> if (isLargeText()) 16.dp else 14.dp
        Gap.BeforeEnd -> 6.dp
        Gap.AfterEnd -> 8.dp
        Gap.Blocks -> 14.dp
        Gap.Entries -> 4.dp
        Gap.TickedEntries -> 6.dp
    }
