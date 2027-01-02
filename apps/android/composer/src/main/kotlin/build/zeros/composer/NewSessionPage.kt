package build.zeros.composer

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import build.zeros.composer.above.ComposerAbove
import build.zeros.composer.above.ComposerPill
import build.zeros.composer.field.ComposerField
import build.zeros.composer.over.AddableChats
import build.zeros.composer.over.ComposerOver
import build.zeros.composer.voice.rememberMicrophone
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosType
import build.zeros.design.R as DesignR

@Composable
public fun NewSessionPage(
    title: String,
    field: PageField,
    look: ComposerLook,
    onClose: () -> Unit,
    covered: Boolean,
    dictate: Boolean = false,
    onDictate: () -> Unit = {},
    chats: AddableChats = AddableChats(),
    above: @Composable () -> Unit = {},
    controls: @Composable () -> Unit,
    over: @Composable () -> Unit = {},
) {
    val state = field.state
    val microphone = rememberMicrophone(field.dictation)
    var started by rememberSaveable { mutableStateOf(false) }
    var wasWriting by rememberSaveable { mutableStateOf(false) }
    val goesOn = remember { started && wasWriting }
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) {
        state.pause()
        wasWriting = state.wasWriting
    }
    LaunchedEffect(Unit) { if (goesOn) state.write() }
    LaunchedEffect(field) {
        if (!started) {
            started = true
            if (dictate) {
                onDictate()
                microphone.tap()
            } else {
                state.write()
            }
        }
    }
    val behind = if (covered || field.isCovered || field.locked) Modifier.clearAndSetSemantics {} else Modifier
    Box(Modifier.fillMaxSize().background(ZerosColors.bg1)) {
        field.DropTarget {
            Column(behind.fillMaxSize().statusBarsPadding()) {
                Box(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 8.dp), Alignment.Center) {
                    ZerosIconButton(
                        stringResource(R.string.composer_close),
                        onClose,
                        Modifier.align(Alignment.CenterStart),
                    ) {
                        Icon(
                            painterResource(DesignR.drawable.ic_clear),
                            null,
                            Modifier.size(40.dp).background(ZerosColors.border2, CircleShape).padding(10.dp),
                            ZerosColors.fg1,
                        )
                    }
                    Text(
                        title,
                        Modifier.padding(horizontal = 50.dp).semantics { heading() },
                        ZerosColors.fg1,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        style = ZerosType.sheetTitle,
                    )
                }
                val bottom = WindowInsets.navigationBars.union(WindowInsets.ime)
                val photos =
                    (state.photosHeight - bottom.asPaddingValues().calculateBottomPadding()).coerceAtLeast(
                        0.dp,
                    )
                Box(
                    Modifier
                        .weight(1f)
                        .windowInsetsPadding(bottom)
                        .padding(bottom = photos + 8.dp)
                        .padding(horizontal = 8.dp),
                    Alignment.BottomCenter,
                ) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        if (look.problem == null && look.list == null) {
                            above()
                        } else {
                            ComposerAbove(look, field, field.dictation)
                        }
                        ComposerField(look, state, field, field.dictation, content = controls)
                    }
                    look.notice?.let { Box(Modifier.align(Alignment.TopCenter)) { ComposerPill(it, field) } }
                }
            }
        }
        ComposerOver(look, state, field, chats)
        over()
        if (field.locked) {
            Box(
                Modifier.fillMaxSize().pointerInput(Unit) {
                    awaitPointerEventScope { while (true) awaitPointerEvent().changes.forEach { it.consume() } }
                },
            )
        }
    }
}
