package build.zeros.android

import androidx.compose.ui.graphics.PixelMap
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.performMouseInput
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue

/** What is under a pointer gets lighter, as under a finger, but not where the corners of its shape are. */
@OptIn(ExperimentalTestApi::class)
internal fun ComposeTestRule.assertAnswersInsideRoundCorners(node: SemanticsNodeInteraction) {
    val idle = node.captureToImage().toPixelMap()
    node.performMouseInput { enter(center) }
    mainClock.advanceTimeBy(ANSWERS)
    val answering = node.captureToImage().toPixelMap()
    node.performMouseInput { exit() }
    mainClock.advanceTimeBy(ANSWERS)
    assertTrue(
        "Nothing answers",
        (0 until idle.width).any { idle[it, idle.height / 2] != answering[it, idle.height / 2] },
    )
    assertEquals(idle.corners(), answering.corners())
}

private fun PixelMap.corners() = listOf(1, width - 2).flatMap { x -> listOf(1, height - 2).map { y -> this[x, y] } }

private const val ANSWERS = 200L
