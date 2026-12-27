package build.zeros.composer.over

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.absoluteOffset
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.BiasAlignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.isSpecified
import androidx.compose.ui.graphics.BlurEffect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.composer.R
import build.zeros.composer.intake.DropState
import build.zeros.composer.intake.Held
import build.zeros.composer.intake.words
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType

/** Everything of the chat turns soft while something from another app is held over it. */
@Composable
public fun Modifier.dropVeil(state: DropState): Modifier {
    val soft by animateFloatAsState(if (state.held == Held.Nothing) 0f else 1f)
    return graphicsLayer {
        val radius = soft * BLUR.toPx()
        renderEffect = if (radius > 0) BlurEffect(radius, radius) else null
    }
}

/** The grey glass on top of it. It says what happens when the finger lets go, and before that if nothing will. */
@Composable
internal fun DropGlass(state: DropState) {
    var place by remember { mutableStateOf(Offset.Zero) }
    // While the glass goes, it says what it said.
    var last by remember { mutableStateOf(state.held) }
    if (state.held != Held.Nothing) last = state.held
    AnimatedVisibility(state.held != Held.Nothing, enter = fadeIn(), exit = fadeOut()) {
        Box(Modifier.fillMaxSize().background(GLASS).onGloballyPositioned { place = it.positionInWindow() }) {
            Column(
                Modifier.align(BiasAlignment(0f, HIGHER)).semantics(mergeDescendants = true) {
                    liveRegion = LiveRegionMode.Assertive
                },
                Arrangement.spacedBy(12.dp),
                Alignment.CenterHorizontally,
            ) {
                val icon = if (last == Held.Welcome) R.drawable.ic_composer_photos else R.drawable.ic_composer_blocked
                Icon(painterResource(icon), null, Modifier.size(30.dp), ZerosColors.fg1)
                last.words?.let { Text(stringResource(it), color = ZerosColors.fg1, style = SAYS) }
            }
            if (state.held == Held.Welcome && state.finger.isSpecified) Plus(state.finger - place)
        }
    }
}

/** At the corner of what the finger holds, which the other app draws. */
@Composable
private fun Plus(finger: Offset) {
    Box(
        Modifier
            .absoluteOffset {
                IntOffset(finger.x.toInt() + BESIDE.roundToPx(), finger.y.toInt() - ABOVE.roundToPx())
            }.size(24.dp)
            .shadow(4.dp, CircleShape)
            .background(GREEN, CircleShape),
        Alignment.Center,
    ) { Icon(painterResource(R.drawable.ic_composer_drop), null, Modifier.size(15.5.dp), Color.White) }
}

private val BLUR = 9.dp
private val GLASS = Color(0x9E525257)
private val GREEN = Color(0xFF34C759)

/** A little above the middle, where the finger rarely is. */
private const val HIGHER = -.24f
private val SAYS = ZerosType.sheetTitle.copy(fontSize = 18.sp)
private val BESIDE = 30.dp
private val ABOVE = 70.dp
