package build.zeros.composer.share

import build.zeros.core.composer.Pill
import build.zeros.core.composer.Words
import kotlin.test.Test
import kotlin.test.assertEquals

class SharedWordsTest {
    private val pill = Words("\uE000 first", mapOf('\uE000' to Pill.Command("plan")))

    @Test
    fun `shared words stand on a line of their own`() {
        assertEquals("Look\nhttps://zeros.build", Words("Look").followedBy("https://zeros.build").text)
        assertEquals("Look at https://zeros.build", Words("Look at ").followedBy("https://zeros.build").text)
        assertEquals("https://zeros.build", Words().followedBy("https://zeros.build").text)
    }

    @Test
    fun `no letter of another app looks like a pill`() {
        assertEquals(pill.copy(text = "\uE000 first\n plan"), pill.followedBy("\uE000 plan"))
    }
}
