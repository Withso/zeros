package build.zeros.design

import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import kotlin.test.Test
import kotlin.test.assertEquals

class MenuPlacingTest {
    private val screen = IntRect(12, 40, 400, 860)

    private fun placing(
        button: IntRect,
        clear: Int = button.top,
    ) = MenuPlacing(screen, button, clear, gap = 8)

    private fun MenuPlacing.at(
        width: Int,
        height: Int,
    ) = spot(IntSize(width, height)).offset

    @Test
    fun `it stands above its button and starts with it`() {
        val placing = placing(IntRect(48, 500, 128, 540))
        assertEquals(MenuSpot(IntOffset(48, 192), isAbove = true, isAtEnd = false), placing.spot(IntSize(240, 300)))
    }

    @Test
    fun `on the right half it ends with its button`() {
        val placing = placing(IntRect(300, 500, 390, 540))
        assertEquals(MenuSpot(IntOffset(150, 192), isAbove = true, isAtEnd = true), placing.spot(IntSize(240, 300)))
    }

    @Test
    fun `it never leaves the screen at a side`() {
        assertEquals(12, placing(IntRect(0, 500, 40, 540)).at(240, 300).x)
        assertEquals(400 - 240, placing(IntRect(380, 500, 412, 540)).at(240, 300).x)
    }

    @Test
    fun `a wide one stays at a button in the middle`() {
        val placing = placing(IntRect(164, 500, 252, 540))
        assertEquals(
            MenuSpot(IntOffset(400 - 270, 192), isAbove = true, isAtEnd = false),
            placing.spot(IntSize(270, 300)),
        )
    }

    @Test
    fun `it leaves the field free, and covers it only as far as it must`() {
        val placing = placing(IntRect(48, 500, 128, 540), clear = 400)
        assertEquals(92, placing.at(240, 300).y)
        assertEquals(40, placing.at(240, 380).y)
        assertEquals(40, placing.at(240, 450).y)
    }

    @Test
    fun `a project menu opens below its name unless that would cut it off`() {
        val button = IntRect(48, 500, 128, 540)
        val placing = MenuPlacing(screen, button, button.top, gap = 8, preferBelow = true)
        assertEquals(IntOffset(48, 548), placing.at(200, 54))
        assertEquals(IntOffset(48, 92), placing.at(200, 400))
    }

    @Test
    fun `it opens downwards when only that has room`() {
        val placing = placing(IntRect(48, 100, 128, 140))
        assertEquals(MenuSpot(IntOffset(48, 148), isAbove = false, isAtEnd = false), placing.spot(IntSize(240, 300)))
        assertEquals(860 - 148, placing.maxHeight)
    }

    @Test
    fun `without room on either side it takes the larger one and scrolls`() {
        val placing = placing(IntRect(48, 500, 128, 540))
        assertEquals(492 - 40, placing.maxHeight)
        assertEquals(40, placing.at(240, placing.maxHeight).y)
    }
}
