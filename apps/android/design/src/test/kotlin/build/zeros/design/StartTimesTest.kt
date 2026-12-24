package build.zeros.design

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class StartTimesTest {
    @Test
    fun `the rows wait, go one after the other and in turns to both sides`() {
        assertTrue(List(4) { StartTimes.weave(400f, it) }.all { it == 0f })

        val soon = List(4) { StartTimes.weave(480f, it) }
        assertTrue(soon[0] > 0 && soon[1] < 0)
        assertTrue(soon.drop(2).all { it == 0f })
        // The first step takes 104 and the second starts at 132.
        assertEquals(1f, StartTimes.weave(504f, 0))
        assertEquals(1f, StartTimes.weave(532f, 0))
        assertTrue(StartTimes.weave(540f, 0) > 1)
    }

    @Test
    fun `every row ends where it began`() {
        assertEquals(1056f, StartTimes.LOCKED)
        assertTrue(StartTimes.weave(StartTimes.LOCKED - 20, 3) > -4)
        assertEquals(listOf(4f, -4f, 4f, -4f), List(4) { StartTimes.weave(StartTimes.LOCKED, it) })
    }

    @Test
    fun `the cover is gone before the app has its size`() {
        assertEquals(listOf(1f, 1f, .985f), openedAt(0f))
        val (cover, mark, content) = openedAt(180f)
        assertEquals(0f, cover)
        assertEquals(1.04f, mark)
        assertTrue(content in .985f..<1f)
        assertEquals(listOf(0f, 1.04f, 1f), openedAt(StartTimes.OPEN))
    }

    private fun openedAt(time: Float) =
        listOf(StartTimes.coverAlpha(time), StartTimes.markScale(time), StartTimes.contentScale(time))
}
