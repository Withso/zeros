package build.zeros.core.composer

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.FileNotFoundException
import java.io.IOException
import java.io.RandomAccessFile

/** The copies of files that lie on this phone. */
public fun interface TileFiles {
    /**
     * [length] bytes from [offset] on. Null when the file isn't there any more, or is shorter. Waits while the file is
     * still being copied. Throws [IOException] when it can't be read now.
     */
    public suspend fun read(
        place: String,
        offset: Long,
        length: Int,
    ): ByteArray?
}

/** Finds files by their path. Each one is there as a whole before it gets a tile. */
public class StoredFiles(
    private val io: CoroutineDispatcher = Dispatchers.IO,
) : TileFiles {
    override suspend fun read(
        place: String,
        offset: Long,
        length: Int,
    ): ByteArray? =
        withContext(io) {
            try {
                RandomAccessFile(place, "r").use { file ->
                    if (offset + length > file.length()) return@use null
                    file.seek(offset)
                    ByteArray(length).also(file::readFully)
                }
            } catch (_: FileNotFoundException) {
                null
            }
        }
}
