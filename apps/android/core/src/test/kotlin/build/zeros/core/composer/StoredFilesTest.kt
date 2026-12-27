package build.zeros.core.composer

import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.io.TempDir
import java.io.File
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertNull

class StoredFilesTest {
    @TempDir
    lateinit var folder: File

    @Test
    fun `a part is read, and a file that is gone or shorter is none`() =
        runTest {
            val files = StoredFiles()
            val film = folder.resolve("film.mp4").apply { writeBytes(byteArrayOf(1, 2, 3, 4, 5)) }
            assertContentEquals(byteArrayOf(2, 3), files.read(film.path, 1, 2))
            assertContentEquals(byteArrayOf(4, 5), files.read(film.path, 3, 2))
            assertContentEquals(byteArrayOf(), files.read(film.path, 0, 0))
            assertNull(files.read(film.path, 4, 2))
            film.delete()
            assertNull(files.read(film.path, 0, 0))
        }
}
