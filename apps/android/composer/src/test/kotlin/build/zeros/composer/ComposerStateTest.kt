package build.zeros.composer

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ComposerStateTest {
    @Test
    fun `the photo picker covers the field only while expanded`() {
        val state = ComposerState()
        assertFalse(state.isCovered)
        state.over = Over.Plus
        assertTrue(state.isCovered)
        state.over = Over.Photos()
        assertFalse(state.isCovered)
        state.over = Over.Photos(isWhole = true)
        assertTrue(state.isCovered)
        state.over = Over.Photos()
        assertFalse(state.isCovered)
    }
}
