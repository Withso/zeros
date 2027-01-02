package build.zeros.session.workspace

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.BottomSheet
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.SheetValue
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.collapse
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.expand
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import build.zeros.design.R as DesignR

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun StatusSheet(
    onClose: () -> Unit,
    compact: Boolean = false,
    expanded: Boolean = false,
    several: Boolean = false,
    content: @Composable () -> Unit,
) {
    val state =
        rememberBottomSheetState(
            SheetValue.Hidden,
            setOf(SheetValue.Hidden, SheetValue.PartiallyExpanded, SheetValue.Expanded),
        )
    val scope = rememberCoroutineScope()
    LaunchedEffect(expanded, compact) {
        snapshotFlow { state.hasExpandedState }.first { it }
        if (expanded || compact) {
            state.expand()
        } else if (state.targetValue == SheetValue.Hidden) {
            state.show()
        }
    }
    Box(
        Modifier.fillMaxSize().background(Color.Black.copy(alpha = .5f)).pointerInput(onClose) {
            detectTapGestures { onClose() }
        },
    )
    BoxWithConstraints(Modifier.fillMaxSize(), Alignment.TopCenter) {
        val height = maxHeight - WindowInsets.statusBars.asPaddingValues().calculateTopPadding() - 8.dp
        val room = maxHeight
        // Leave both repository actions visible at the first stop.
        val firstStop = if (several) 560f / 892 else 474f / 892
        BottomSheet(
            state = state,
            onDismissRequest = onClose,
            modifier =
                Modifier.layout { measurable, constraints ->
                    val given = (constraints.maxHeight * firstStop * 2).toInt()
                    val sheet = measurable.measure(constraints.copy(minHeight = 0, maxHeight = given))
                    layout(sheet.width, constraints.maxHeight) { sheet.place(0, constraints.maxHeight - given) }
                },
            dragHandle = null,
            contentWindowInsets = { WindowInsets() },
            shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
            containerColor = ZerosColors.bg3,
            contentColor = ZerosColors.fg1,
        ) {
            // Keep the footer in the visible portion even when Material places the rest below the window.
            Column(
                Modifier
                    .fillMaxWidth()
                    .then(if (compact) Modifier.heightIn(max = height) else Modifier.height(height))
                    .layout { measurable, constraints ->
                        val full = constraints.maxHeight
                        val offset = runCatching { state.requireOffset() }.getOrDefault(0f)
                        val unseen = (offset - (room.toPx() * firstStop * 2 - full)).toInt()
                        val visible = (full - unseen).coerceIn(minOf(full, (room.toPx() * firstStop).toInt()), full)
                        val child =
                            measurable.measure(
                                constraints.copy(
                                    minHeight = if (compact) 0 else visible,
                                    maxHeight = if (compact) full else visible,
                                ),
                            )
                        layout(child.width, if (compact) child.height else full) { child.place(0, 0) }
                    }.navigationBarsPadding(),
            ) {
                val more = stringResource(DesignR.string.design_show_more)
                val less = stringResource(DesignR.string.design_show_less)
                val small = state.currentValue != SheetValue.Expanded
                Box(
                    Modifier.fillMaxWidth().height(20.dp).semantics {
                        if (state.hasPartiallyExpandedState) {
                            contentDescription = if (small) more else less
                            if (small) {
                                expand(more) {
                                    scope.launch { state.expand() }
                                    true
                                }
                            } else {
                                collapse(less) {
                                    scope.launch { state.partialExpand() }
                                    true
                                }
                            }
                        }
                    },
                    Alignment.Center,
                ) {
                    Box(Modifier.size(32.dp, 4.dp).background(ZerosColors.bg5, CircleShape))
                }
                Box(Modifier.weight(1f, fill = !compact)) { content() }
            }
        }
    }
}

@Composable
internal fun StatusTitle(
    title: String,
    onBack: () -> Unit,
    close: Boolean = false,
    note: AnnotatedString? = null,
    content: @Composable RowScope.() -> Unit = {},
) {
    Box(
        Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(start = 8.dp, end = 8.dp, bottom = 4.dp).semantics {
            paneTitle =
                title
        },
        Alignment.Center,
    ) {
        val label = stringResource(if (close) DesignR.string.design_close else R.string.session_back)
        Box(
            Modifier
                .align(Alignment.CenterStart)
                .size(48.dp)
                .clickable(null, ripple(bounded = false, radius = 20.dp), role = Role.Button, onClick = onBack),
            Alignment.Center,
        ) {
            Box(Modifier.size(40.dp).background(ZerosColors.border2, CircleShape), Alignment.Center) {
                Icon(
                    painterResource(if (close) DesignR.drawable.ic_clear else DesignR.drawable.ic_back),
                    label,
                    Modifier.size(19.dp),
                )
            }
        }
        Column(
            Modifier.padding(horizontal = 56.dp).semantics(mergeDescendants = true) {
                heading()
            },
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            OneLine(title.withShortWords(), style = ZerosType.sheetTitle)
            if (note != null) OneLine(note, color = ZerosColors.fg3, style = ZerosType.note)
        }
        Row(Modifier.align(Alignment.CenterEnd), content = content)
    }
}
