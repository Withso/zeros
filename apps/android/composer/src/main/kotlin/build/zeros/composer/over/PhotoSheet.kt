package build.zeros.composer.over

import android.net.Uri
import android.widget.photopicker.EmbeddedPhotoPickerProvider
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imeAnimationTarget
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import build.zeros.composer.ComposerActions
import build.zeros.composer.ComposerState
import build.zeros.composer.R
import build.zeros.composer.intake.IntakeWindows
import build.zeros.composer.intake.PhotoPanel
import build.zeros.composer.intake.Source
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosMotion
import build.zeros.design.ZerosType
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.math.roundToInt
import build.zeros.design.R as DesignR

/** How high the photos stand where the keyboard was, with the phone's own edge. */
private val HEIGHT = 437.dp

/**
 * The photos and the keyboard have one place. The photos come up from where the keyboard stands, and go down to where it
 * comes to, so the field above them makes one movement.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun RaisePhotos(state: ComposerState) {
    val density = LocalDensity.current
    val ime = WindowInsets.ime
    val imeGoesTo = WindowInsets.imeAnimationTarget
    LaunchedEffect(state, density, ime, imeGoesTo) {
        fun WindowInsets.height() = with(density) { getBottom(this).toDp().value }
        var keyboard = 0f
        snapshotFlow { state.hasPhotos }.collectLatest { hasPhotos ->
            if (hasPhotos) {
                keyboard = ime.height()
                state.rise.snapTo(maxOf(state.rise.value, keyboard))
                state.rise.animateTo(HEIGHT.value, ZerosMotion.room)
            } else if (state.rise.value > 0) {
                val there = if (state.isFocused) maxOf(imeGoesTo.height(), keyboard) else 0f
                state.rise.animateTo(there, ZerosMotion.room)
                // None comes when there is a real one.
                val covers = withTimeoutOrNull(KEYBOARD_COMES) { snapshotFlow { ime.height() }.first { it >= there } }
                if (covers == null) state.rise.animateTo(0f, ZerosMotion.room) else state.rise.snapTo(0f)
            }
        }
    }
}

/**
 * Google's own photos below a strip of our buttons, because Android lets nothing lie on top of them. A tap brings a
 * photo into the field at once, and a second one takes it out again.
 */
@Composable
internal fun PhotoSheet(
    isOpen: Boolean,
    isWhole: Boolean,
    /** How far it reaches up now, in dp. */
    rise: () -> Float,
    /** The photos of the panel that stand in the field. */
    chosen: List<Uri>,
    most: Int,
    windows: IntakeWindows,
    actions: ComposerActions,
    provider: EmbeddedPhotoPickerProvider?,
    onWhole: (Boolean) -> Unit,
    onClose: () -> Unit,
) {
    val name = stringResource(R.string.composer_add_photos)
    BackHandler(isOpen) { if (isWhole) onWhole(false) else onClose() }
    BoxWithConstraints(Modifier.fillMaxSize(), Alignment.BottomCenter) {
        val top = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
        val height by animateDpAsState(if (isWhole) maxHeight - top else HEIGHT, spring(stiffness = STIFFNESS))
        Column(
            Modifier
                .offset { IntOffset(0, ((1 - rise() / HEIGHT.value) * height.toPx()).roundToInt()) }
                .fillMaxWidth()
                .height(height)
                .clip(SHAPE)
                .background(ZerosColors.border2)
                .padding(top = 1.dp)
                .clip(SHAPE)
                .background(ZerosColors.bg3)
                .semantics { paneTitle = name }
                .navigationBarsPadding(),
        ) {
            Column(Modifier.pulls(onUp = { onWhole(true) }, onDown = { if (isWhole) onWhole(false) else onClose() })) {
                Box(Modifier.fillMaxWidth().height(20.dp), Alignment.Center) {
                    Box(Modifier.size(32.dp, 4.dp).background(ZerosColors.border4, CircleShape))
                }
                Strip(windows, onSearch = { onWhole(true) }, onMiss = actions::missApp, onClose = onClose)
            }
            PhotoPanel(
                chosen = chosen,
                onChoose = { photos ->
                    // One that came back into the field has no number until it is tapped again.
                    actions.add((photos - chosen.toSet()).map { Source(it, isInPanel = true) })
                },
                onTakeOut = actions::takeOut,
                onDone = onClose,
                onFail = {
                    onClose()
                    if (!windows.photos()) actions.missApp()
                },
                modifier = Modifier.weight(1f).fillMaxWidth(),
                isWhole = isWhole,
                most = most,
                provider = provider,
            )
        }
    }
}

@Composable
private fun Strip(
    windows: IntakeWindows,
    onSearch: () -> Unit,
    onMiss: () -> Unit,
    onClose: () -> Unit,
) {
    Box(
        Modifier
            .fillMaxWidth()
            .padding(bottom = 12.dp)
            .height(40.dp)
            .padding(horizontal = 12.dp),
    ) {
        Text(
            stringResource(R.string.composer_add_photos),
            Modifier.align(Alignment.Center).semantics { heading() },
            ZerosColors.fg1,
            maxLines = 1,
            style = ZerosType.sheetTitle,
        )
        Row(Modifier.align(Alignment.CenterStart)) {
            RoundButton(DesignR.drawable.ic_clear, stringResource(R.string.composer_close), onClose)
        }
        Row(Modifier.align(Alignment.CenterEnd), Arrangement.spacedBy(8.dp)) {
            RoundButton(DesignR.drawable.ic_search, stringResource(R.string.composer_search), onSearch)
            if (windows.hasCamera) {
                RoundButton(R.drawable.ic_composer_camera, stringResource(R.string.composer_add_camera), {
                    onClose()
                    if (!windows.camera()) onMiss()
                })
            }
        }
    }
}

@Composable
private fun RoundButton(
    icon: Int,
    label: String,
    onClick: () -> Unit,
) {
    ZerosIconButton(
        icon = icon,
        label = label,
        onClick = onClick,
        modifier = Modifier.size(40.dp).background(ZerosColors.border2, CircleShape),
        size = 19.dp,
    )
}

private fun Modifier.pulls(
    onUp: () -> Unit,
    onDown: () -> Unit,
): Modifier =
    pointerInput(onUp, onDown) {
        var way = 0f
        detectVerticalDragGestures(
            onDragStart = { way = 0f },
            onDragEnd = {
                if (way < -PULL.toPx()) onUp()
                if (way > PULL.toPx()) onDown()
            },
        ) { _, by -> way += by }
    }

private val SHAPE = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)
private val PULL = 40.dp
private const val STIFFNESS = 500f

/** Android brings the keyboard sooner than this. */
private const val KEYBOARD_COMES = 600L
