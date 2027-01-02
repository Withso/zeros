package build.zeros.android

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toPixelMap
import org.junit.Assert.assertEquals

/** The color of a light sign on a dark ground. Its edges are darker, and only its middle has the color itself. */
internal fun ImageBitmap.assertInk(
    expected: Color,
    left: Int = 0,
    right: Int = width,
) {
    val pixels = toPixelMap()
    val brightest =
        (left until right)
            .flatMap { x -> (0 until height).map { y -> pixels[x, y] } }
            .maxBy { it.luminance() }
    assertEquals(expected.red, brightest.red, ROUNDED)
    assertEquals(expected.green, brightest.green, ROUNDED)
    assertEquals(expected.blue, brightest.blue, ROUNDED)
}

/** How many columns at the end have nothing that is lighter than [ground]. */
internal fun ImageBitmap.emptyAtEnd(ground: Color): Int {
    val pixels = toPixelMap()
    val light = ground.luminance() + .05f
    return (0 until width).first { x -> (0 until height).any { pixels[width - 1 - x, it].luminance() > light } }
}

/** A phone draws a color with one step more or less. */
private const val ROUNDED = .01f
