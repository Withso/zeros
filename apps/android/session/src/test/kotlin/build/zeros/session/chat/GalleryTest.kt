package build.zeros.session.chat

import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class GalleryTest {
    /** Keeps each picture in a place with a number. */
    private class Pictures(
        val isFull: Boolean = false,
        val onWrite: () -> Unit = {},
        val onShow: () -> Boolean = { true },
    ) : Gallery<Int> {
        val all = mutableMapOf<Int, String>()
        val seen = mutableSetOf<Int>()

        override fun begin(
            name: String,
            type: String,
        ): Int? = if (isFull) null else all.size.also { all[it] = "$name $type" }

        override fun write(
            place: Int,
            bytes: ByteArray,
        ) {
            onWrite()
            all[place] += " " + bytes.decodeToString()
        }

        override fun show(place: Int): Boolean = onShow().also { if (it) seen += place }

        override fun remove(place: Int) {
            all -= place
        }
    }

    private fun Pictures.save() = save("shot.png", "image/png", "dots".toByteArray())

    @Test
    fun `a picture is saved when others see it`() {
        val pictures = Pictures()
        assertTrue(pictures.save())
        assertEquals(mapOf(0 to "shot.png image/png dots"), pictures.all)
        assertEquals(setOf(0), pictures.seen)
    }

    @Test
    fun `a picture that nobody would see is not saved and doesn't stay`() {
        val refusals =
            listOf(
                Pictures(isFull = true),
                Pictures(onWrite = { throw IOException("No room") }),
                Pictures(onShow = { false }),
                Pictures(onShow = { throw IllegalStateException("Too many of this name") }),
            )
        for ((index, pictures) in refusals.withIndex()) {
            assertFalse(pictures.save(), "$index")
            assertEquals(emptyMap(), pictures.all, "$index")
        }
    }
}
