package build.zeros.composer.intake

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** The cases of the Mac's `video-key-frames.test.ts`, so both choose the same pictures. */
class FilmMomentsTest {
    private fun looks(
        last: Long,
        scene: (Long) -> Int,
    ) = (0..last step 500).map { at -> FilmLook(at, IntArray(16) { scene(at) }) }

    @Test
    fun `it looks about every half second, from the first to the last picture`() {
        val times = timesToLook(12_000)
        assertEquals(0, times.first())
        assertEquals(11_950, times.last())
        assertEquals(25, times.size)
        assertTrue(times.zipWithNext().all { (one, next) -> next - one in 451..549 })
        assertEquals(listOf(0L, 50L), timesToLook(100))
    }

    @Test
    fun `a long film takes no longer than a short one`() {
        val times = timesToLook(600_000)
        assertEquals(40, times.size)
        assertEquals(599_950, times.last())
        assertEquals(emptyList(), timesToLook(0))
    }

    @Test
    fun `it measures the change from nothing to everything`() {
        assertEquals(0.0, difference(intArrayOf(10, 20), intArrayOf(10, 20)))
        assertEquals(1.0, difference(intArrayOf(0, 0), intArrayOf(255, 255)))
        assertEquals(.5, difference(intArrayOf(0, 255), intArrayOf(255, 255)))
        assertEquals(0.0, difference(intArrayOf(0), intArrayOf(0, 0)))
    }

    @Test
    fun `a still film gives its first and last picture`() {
        assertEquals(listOf(0L, 4_950L), pickMoments(5_000, looks(4_500) { 40 }))
        assertEquals(listOf(0L), pickMoments(300, emptyList()), "too short for two")
        assertEquals(listOf(0L), pickMoments(0, emptyList()), "a film that doesn't say how long it is")
    }

    @Test
    fun `a cut gives the first picture after it`() {
        assertEquals(listOf(0L, 2_500L, 4_950L), pickMoments(5_000, looks(4_500) { if (it < 2_200) 0 else 255 }))
    }

    @Test
    fun `a screen that slides in counts when it has arrived`() {
        val sliding =
            looks(4_500) {
                if (it < 2_000) {
                    0
                } else if (it == 2_000L) {
                    100
                } else {
                    200
                }
            }
        assertEquals(listOf(0L, 2_500L, 4_950L), pickMoments(5_000, sliding))
    }

    @Test
    fun `going back to a picture that is there already adds nothing`() {
        val back = looks(9_500) { if (it in 3_000..5_000) 200 else 0 }
        assertEquals(listOf(0L, 3_000L, 9_950L), pickMoments(10_000, back))
    }

    @Test
    fun `no more than eight, and the biggest changes win`() {
        // A small change every two seconds, and one large one late in the film.
        val busy = looks(39_500) { (it / 2_000 * 11).toInt() + if (it >= 30_000) 40 else 0 }
        val picked = pickMoments(40_000, busy)
        assertEquals(8, picked.size)
        assertEquals(picked.sorted(), picked)
        assertEquals(0L to 39_950L, picked.first() to picked.last())
        assertTrue(30_000L in picked)
        assertTrue(picked.zipWithNext().all { (one, next) -> next - one >= 400 })
    }
}
