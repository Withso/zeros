package build.zeros.android.session.composer

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.media.ExifInterface
import android.net.Uri
import android.os.Build
import androidx.core.content.FileProvider
import androidx.core.graphics.createBitmap
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.composer.intake.Intake
import build.zeros.composer.intake.Source
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CountDownLatch
import kotlin.math.abs

/** Files that another app gives, on their way to a tile: frames 16 to 20 and 24 to 33. */
@RunWith(AndroidJUnit4::class)
class IntakeFilesTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val home = context.cacheDir.resolve("intake-test")
    private val folder = home.resolve("attachments")
    private val other = OtherApp(home.resolve("other"))
    private val intake = Intake(context, folder, TestRules, other.resolver)

    @After
    fun clean() {
        home.deleteRecursively()
    }

    private val Tile.file get() = content as TileContent.File

    private fun bring(vararg sources: Source): List<Tile> =
        runBlocking { intake.look(sources.toList()).map { intake.bring(it) } }

    /** Red at the left and blue at the right. */
    private fun picture(
        format: Bitmap.CompressFormat = Bitmap.CompressFormat.PNG,
        width: Int = 600,
        height: Int = 400,
    ): ByteArray {
        val bitmap = createBitmap(width, height)
        bitmap.setPixels(
            IntArray(width * height) { if (it % width < width / 2) Color.RED else Color.BLUE },
            0,
            width,
            0,
            0,
            width,
            height,
        )
        return ByteArrayOutputStream().also { bitmap.compress(format, 95, it) }.toByteArray()
    }

    /** Taken with the phone on its side, in Berlin. */
    private fun photo(): ByteArray {
        val file =
            home
                .apply { mkdirs() }
                .resolve(
                    "camera.jpg",
                ).apply { writeBytes(picture(Bitmap.CompressFormat.JPEG)) }
        ExifInterface(file.path).apply {
            setAttribute(ExifInterface.TAG_ORIENTATION, "${ExifInterface.ORIENTATION_ROTATE_90}")
            setAttribute(ExifInterface.TAG_GPS_LATITUDE, "52/1,31/1,12/1")
            setAttribute(ExifInterface.TAG_GPS_LATITUDE_REF, "N")
            setAttribute(ExifInterface.TAG_GPS_LONGITUDE, "13/1,24/1,18/1")
            setAttribute(ExifInterface.TAG_GPS_LONGITUDE_REF, "E")
            setAttribute(ExifInterface.TAG_DATETIME, "2026:12:26 09:41:00")
            saveAttributes()
        }
        return file.readBytes()
    }

    private fun isNear(
        color: Int,
        other: Int,
    ) = listOf(Color::red, Color::green, Color::blue).all { abs(it(color) - it(other)) < 40 }

    @Test
    fun everyFileGetsItsOwnCopyInTheOrderItWasChosen() {
        val picture = picture()
        val words = "# Rows".encodeToByteArray()
        val tiles =
            bring(other.offer(picture, "shot.png", "image/png"), other.offer(words, "spec.md", "text/markdown"))
        assertEquals(listOf("shot.png", "spec.md"), tiles.map { it.file.name })
        assertEquals(listOf("image/png", "text/markdown"), tiles.map { it.file.mimeType })
        assertEquals(listOf(picture.size.toLong(), 6L), tiles.map { it.file.size })
        assertTrue(tiles.all { it.state == TileState.Waiting })
        assertArrayEquals("a picture without a place stays as it is", picture, File(tiles[0].file.place).readBytes())
        assertArrayEquals(words, File(tiles[1].file.place).readBytes())
        assertEquals(2, tiles.map { it.id }.toSet().size)
        assertNull(tiles[1].file.preview)
        val preview = BitmapFactory.decodeFile(tiles[0].file.preview)
        assertEquals(384 to 256, preview.width to preview.height)
    }

    @Test
    fun aTileIsThereBeforeItsCopy() =
        runBlocking {
            val found = intake.look(listOf(other.offer(picture(), "shot.png", "image/png"))).single()
            assertEquals("shot.png", found.tile.file.name)
            assertEquals(setOf(found.tile.id), intake.coming.value)
            assertEquals(emptyList<String>(), other.opened)
            var arrived = false
            intake.bring(found) {
                arrived = true
                assertEquals("its upload has to wait until the message has it", setOf(it.id), intake.coming.value)
            }
            assertTrue(arrived)
            assertEquals(emptySet<String>(), intake.coming.value)
        }

    @Test
    fun picturesWithoutANameAreCalledWhatTheyAre() {
        val names =
            bring(
                other.offer(picture(), "1000012345.png", "image/png"),
                other.offer(picture(Bitmap.CompressFormat.JPEG), null, "image/jpeg", size = null),
                other.offer(byteArrayOf(1), "77", "video/mp4"),
                other.offer(byteArrayOf(1), null, null, size = null),
                other.offer(byteArrayOf(1), listOf("..", "..", "2026", "notes.txt").joinToString("/"), null),
            ).map { it.file.name }
        assertEquals(listOf("Photo.png", "Photo.jpg", "Video.mp4", "File", "notes.txt"), names)
    }

    @Test
    fun aFileThatIsTooLargeIsNeverCopied() {
        val tile = bring(other.offer(ByteArray(1), "film.mov", "video/quicktime", size = 100_001)).single()
        assertEquals(TileState.TooLarge, tile.state)
        assertEquals(100_001L, tile.file.size)
        assertEquals(emptyList<String>(), other.opened)
    }

    @Test
    fun copyingStopsAtTheLimitWhenTheOtherAppDidntSayTheSize() {
        val (whole, large) =
            bring(
                other.offer(ByteArray(100_000), "a.bin", null, size = null),
                other.offer(ByteArray(100_001), "b.bin", null, size = 5),
            )
        assertEquals(TileState.Waiting to 100_000L, whole.state to whole.file.size)
        assertEquals(TileState.TooLarge, large.state)
        assertFalse(File(large.file.place).parentFile!!.exists())
    }

    @Test
    fun whatIsNotAllowedSaysSoAndIsNeverCopied() {
        val (zip, hidden) =
            bring(other.offer(ByteArray(9), "assets.zip", null), other.offer(ByteArray(9), "assets", "application/zip"))
        assertEquals(TileState.NotAllowed, zip.state)
        assertEquals(TileState.NotAllowed, hidden.state)
        assertEquals(emptyList<String>(), other.opened)
    }

    @Test
    fun whatTheOtherAppDoesntGiveIsNotFound() {
        val gone = bring(other.offer(null, "sketch.png", "image/png", size = 10)).single()
        assertEquals(TileState.NotFound, gone.state)
        other.isUnwilling = true
        assertEquals(TileState.NotFound, bring(other.offer(ByteArray(3), "a.txt", null)).single().state)
        assertEquals(emptyList<File>(), folder.listFiles().orEmpty().toList())
    }

    @Test
    fun noOtherAppReachesTheFilesOfThisOne() {
        val secret = home.apply { mkdirs() }.resolve("secret").apply { writeText("private") }
        val own = Uri.parse("content://user@${context.packageName}.camera/camera/secret")
        val tiles = bring(Source(Uri.fromFile(secret)), Source(own))
        assertEquals(listOf(TileState.NotFound, TileState.NotFound), tiles.map { it.state })
    }

    @Test
    fun aPhotoStandsUprightAndDoesntSayWhereItWasTaken() {
        val photo = photo()
        val tile = bring(other.offer(photo, "IMG_0412.jpg", "image/jpeg")).single()
        val preview = BitmapFactory.decodeFile(tile.file.preview)
        assertEquals(256 to 384, preview.width to preview.height)
        assertTrue("the left side is on top", isNear(preview.getPixel(128, 40), Color.RED))
        assertTrue(isNear(preview.getPixel(128, 340), Color.BLUE))

        val notes = ExifInterface(tile.file.place)
        assertNull(notes.getAttribute(ExifInterface.TAG_GPS_LATITUDE))
        assertNull(notes.getAttribute(ExifInterface.TAG_GPS_LONGITUDE))
        assertEquals("2026:12:26 09:41:00", notes.getAttribute(ExifInterface.TAG_DATETIME))
        assertEquals("6", notes.getAttribute(ExifInterface.TAG_ORIENTATION))
        assertTrue(
            "the picture itself is the same",
            pixels(photo).contentEquals(pixels(File(tile.file.place).readBytes())),
        )
        assertEquals(File(tile.file.place).length(), tile.file.size)
    }

    /** A place in the notes of a kind of picture whose notes nobody can write again. */
    private fun negative(): ByteArray {
        val notes = ByteBuffer.allocate(90).order(ByteOrder.LITTLE_ENDIAN)

        fun entry(
            tag: Int,
            kind: Int,
            count: Int,
            value: Int,
        ) = notes
            .putShort(tag.toShort())
            .putShort(kind.toShort())
            .putInt(count)
            .putInt(value)
        notes.put("II".encodeToByteArray()).putShort(42).putInt(8)
        notes.putShort(1)
        entry(tag = 0x8825, kind = 4, count = 1, value = 26)
        notes.putInt(0).putShort(2)
        entry(tag = 1, kind = 2, count = 2, value = 'N'.code)
        entry(tag = 2, kind = 5, count = 3, value = 56)
        notes.putInt(0)
        for (number in listOf(52, 1, 31, 1, 12, 1)) notes.putInt(number)
        return notes.array()
    }

    @Test
    fun aPhotoThatWouldTellItsPlaceDoesntGo() {
        val tile = bring(other.offer(negative(), "IMG_0412.dng", "image/x-adobe-dng")).single()
        assertEquals(TileState.NotAllowed, tile.state)
        assertFalse(File(tile.file.place).exists())
        // A person who picks it as a file wants it as it is.
        val exact = bring(other.offer(negative(), "IMG_0412.dng", "image/x-adobe-dng").copy(isExact = true)).single()
        assertArrayEquals(negative(), File(exact.file.place).readBytes())
    }

    @Test
    fun aPhotoWithAWrongKindDoesntTellItsPlaceEither() {
        assumeTrue(Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
        val tile = bring(other.offer(photo(), "IMG_0412.dng", "image/x-adobe-dng")).single()
        assertNull(ExifInterface(tile.file.place).getAttribute(ExifInterface.TAG_GPS_LATITUDE))
    }

    @Test
    fun aFilmDoesntSayWhereItWasMade() {
        val place = "+52.5200+013.4050/".encodeToByteArray()
        val film = ByteBuffer.allocate(8 + 8 + 8 + place.size)
        for (kind in listOf("moov", "udta", "loci")) {
            film.putInt(film.remaining()).put(kind.encodeToByteArray())
        }
        film.put(place)
        val source = other.offer(film.array(), "film.mp4", "video/mp4")
        val (tile, exact) = bring(source, source.copy(isExact = true))
        assertFalse("+52.52" in File(tile.file.place).readText())
        assertArrayEquals(film.array(), File(exact.file.place).readBytes())
    }

    @Test
    fun aLongNameOfOtherLettersIsNoTrouble() {
        val tile = bring(other.offer(ByteArray(3), "\u56F3".repeat(116) + ".pdf", "application/pdf")).single()
        assertEquals(TileState.Waiting, tile.state)
        assertTrue(File(tile.file.place).exists())
        assertTrue(tile.file.name.endsWith("\u56F3.pdf"))
    }

    @Test
    fun anAppThatNeverAnswersHoldsNothingElseUp() =
        runBlocking {
            val ready = bring(other.offer("abc".encodeToByteArray(), "ready.txt", null)).single()
            other.gate = CountDownLatch(1)
            val slow = intake.look(List(3) { other.offer(ByteArray(3), "$it.txt", null) })
            val bringing = slow.map { async(Dispatchers.IO) { intake.bring(it) } }
            withTimeout(20_000) { while (other.opened.size < 3) delay(5) }
            withTimeout(20_000) {
                assertEquals(1, intake.look(listOf(other.offer(ByteArray(3), "new.txt", null))).size)
                assertNotNull(intake.read(ready.file.place, 0, 3))
                intake.forget(slow.first().tile.id)
            }
            other.gate.countDown()
            assertEquals(
                listOf(TileState.NotFound, TileState.Waiting, TileState.Waiting),
                bringing.map { it.await().state },
            )
        }

    @Test
    fun twoAppsThatNeverAnswerDontStopTheFilesOfAThird() =
        runBlocking {
            other.gate = CountDownLatch(1)
            val stuck = intake.look(List(5) { other.offer(ByteArray(3), "$it.txt", null) })
            val bringing = stuck.map { async(Dispatchers.IO) { intake.bring(it) } }
            withTimeout(20_000) { while (other.opened.size < 5) delay(5) }
            val gate = other.gate
            other.gate = CountDownLatch(0)
            val tile =
                withTimeout(20_000) {
                    intake.bring(intake.look(listOf(other.offer(ByteArray(3), "new.txt", null))).single())
                }
            assertTrue(File(tile.file.place).exists())
            gate.countDown()
            bringing.forEach { assertEquals(TileState.Waiting, it.await().state) }
        }

    @Test
    fun aFileThatNobodyWantsAnyMoreIsntOpenedFurther() =
        runBlocking {
            other.gate = CountDownLatch(1)
            other.listens = true
            val found = intake.look(listOf(other.offer(ByteArray(3), "slow.txt", null))).single()
            val bringing = async(Dispatchers.IO) { intake.bring(found) }
            withTimeout(20_000) { while (other.opened.isEmpty()) delay(5) }
            intake.forget(found.tile.id)
            assertEquals(TileState.NotFound, withTimeout(20_000) { bringing.await() }.state)
        }

    @Test
    fun twoErasuresOfTheSameTileCanFinishTogether() =
        runBlocking {
            val tile = folder.resolve("tile")
            repeat(500) {
                assertTrue(tile.mkdirs())
                val first = async(Dispatchers.IO) { intake.forget(tile.name) }
                intake.forget(tile.name)
                first.await()
                assertFalse(tile.exists())
            }
        }

    @Test
    fun aPhotoThatIsCalledSomethingElseDoesntSayWhereItWasMade() {
        for (kind in listOf(null, "application/octet-stream", "image/*", "text/plain")) {
            val tile = bring(other.offer(photo(), "cache-7", kind)).single()
            assertEquals("cache-7.jpg" to "image/jpeg", tile.file.name to tile.file.mimeType)
            assertEquals("cache-7.jpg", File(tile.file.place).name)
            assertNotNull(tile.file.preview)
            val notes = ExifInterface(tile.file.place)
            assertNull("$kind", notes.getAttribute(ExifInterface.TAG_GPS_LATITUDE))
        }
        val exact = bring(other.offer(photo(), "cache-7", null).copy(isExact = true)).single()
        assertEquals("cache-7", exact.file.name)
        assertArrayEquals(photo(), File(exact.file.place).readBytes())
    }

    @Test
    fun aFilmWithoutAnEndingDoesntSayWhereItWasMade() {
        val place = "+52.5200+013.4050/".encodeToByteArray()
        val film = ByteBuffer.allocate(12 + 8 + 8 + 8 + place.size)
        film.putInt(12).put("ftypisom".encodeToByteArray())
        for (kind in listOf("moov", "udta", "loci")) {
            film.putInt(film.remaining()).put(kind.encodeToByteArray())
        }
        film.put(place)
        val tile = bring(other.offer(film.array(), "cache-8", null)).single()
        assertEquals("cache-8.mp4" to "video/mp4", tile.file.name to tile.file.mimeType)
        assertFalse("+52.52" in File(tile.file.place).readText())
    }

    @Test
    fun whatWasSharedFromAChatComesIntoAnotherOne() {
        val shared =
            context.cacheDir
                .resolve("shared/0b1e")
                .apply { mkdirs() }
                .resolve("rows.txt")
        try {
            shared.writeText("Rows")
            val address = FileProvider.getUriForFile(context, "${context.packageName}.shared", shared)
            val intake = Intake(context, folder, TestRules)
            val tile = runBlocking { intake.bring(intake.look(listOf(Source(address))).single()) }
            assertEquals("rows.txt", tile.file.name)
            assertEquals("Rows", File(tile.file.place).readText())
        } finally {
            shared.parentFile?.deleteRecursively()
        }
    }

    private fun pixels(photo: ByteArray): IntArray {
        val bitmap = BitmapFactory.decodeByteArray(photo, 0, photo.size)
        return IntArray(bitmap.width * bitmap.height).also {
            bitmap.getPixels(it, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
        }
    }

    @Test
    fun aFileFromTheWindowForFilesGoesAsItIs() {
        val photo = photo()
        val tiles =
            bring(
                other.offer(photo, "IMG_0412.jpg", "image/jpeg").copy(isExact = true),
                other.offer(photo, "IMG_0413.HEIC", "image/heic").copy(isExact = true),
            )
        tiles.forEach { assertArrayEquals(photo, File(it.file.place).readBytes()) }
        assertEquals("IMG_0413.HEIC", tiles[1].file.name)
    }

    @Test
    fun aPhotoThatAgentsCantOpenBecomesAJpeg() {
        val tile = bring(other.offer(photo(), "IMG_0412.HEIC", "image/heic")).single()
        assertEquals("IMG_0412.jpg" to "image/jpeg", tile.file.name to tile.file.mimeType)
        val copy = File(tile.file.place)
        assertEquals("IMG_0412.jpg", copy.name)
        assertEquals(copy.length(), tile.file.size)
        val picture = BitmapFactory.decodeFile(copy.path)
        assertEquals("upright, in its full size", 400 to 600, picture.width to picture.height)
        assertNull(ExifInterface(copy.path).getAttribute(ExifInterface.TAG_GPS_LATITUDE))
        assertEquals(listOf(copy.name), copy.parentFile!!.list()!!.toList())
    }

    @Test
    fun aPictureThatIsNoneHasNoPreview() {
        val tile = bring(other.offer("no picture".encodeToByteArray(), "broken.png", "image/png")).single()
        assertEquals(TileState.Waiting, tile.state)
        assertNull(tile.file.preview)
    }

    @Test
    fun filesGoWithTheirTile() =
        runBlocking {
            val (one, two, old) = bring(*Array(3) { other.offer(picture(), "$it.png", "image/png") })
            intake.forget(one.id)
            assertFalse(File(one.file.place).exists())
            assertFalse(File(one.file.preview!!).exists())
            // The app was closed in between.
            Intake(context, folder, TestRules, other.resolver).forgetAllBut(setOf(two.id))
            assertTrue(File(two.file.place).exists())
            assertTrue(File(two.file.preview!!).exists())
            assertFalse(File(old.file.place).exists())
            assertEquals(2, folder.list()!!.size)
        }

    @Test
    fun whatArrivesWhileOldFilesAreClearedStays() =
        runBlocking {
            var bring = {}
            val slow =
                object : File(folder.path) {
                    override fun listFiles(): Array<File>? = super.listFiles().also { bring() }
                }
            val intake = Intake(context, slow, TestRules, other.resolver)
            other.gate = CountDownLatch(1)
            val found = intake.look(listOf(other.offer(picture(), "shot.png", "image/png"))).single()
            val bringing = async(Dispatchers.IO) { intake.bring(found) }
            // Its folder is there, and it is whole before the old ones are deleted.
            while (bringing.isActive && !folder.resolve(found.tile.id).exists()) delay(5)
            assertTrue("the other app gives it", bringing.isActive)
            bring = {
                other.gate.countDown()
                runBlocking { bringing.await() }
            }
            intake.forgetAllBut(emptySet())
            assertTrue(File(bringing.await().file.place).exists())
        }

    @Test
    fun anUploadWaitsForTheCopy() =
        runBlocking {
            other.gate = CountDownLatch(1)
            val found = intake.look(listOf(other.offer("abcdef".encodeToByteArray(), "a.txt", null))).single()
            val place = found.tile.file.place
            val bringing = async(Dispatchers.IO) { intake.bring(found) }
            val part = async(start = CoroutineStart.UNDISPATCHED) { intake.read(place, 2, 3) }
            delay(50)
            assertFalse(part.isCompleted)
            other.gate.countDown()
            assertEquals("cde", part.await()?.decodeToString())
            bringing.await()
            assertNotNull(intake.read(place, 0, 6))
            assertNull("the file ends before", intake.read(place, 4, 3))
            intake.forget(found.tile.id)
            assertNull(intake.read(place, 0, 1))
        }

    @Test
    fun aTileThatGoesWhileItIsCopiedLeavesNothingBehind() =
        runBlocking {
            other.gate = CountDownLatch(1)
            val found = intake.look(listOf(other.offer(picture(), "shot.png", "image/png"))).single()
            val bringing = async(Dispatchers.IO) { intake.bring(found) }
            withTimeout(20_000) { while (other.opened.isEmpty()) delay(5) }
            intake.forget(found.tile.id)
            other.gate.countDown()
            assertEquals(TileState.NotFound, bringing.await().state)
            assertEquals(emptyList<String>(), folder.list().orEmpty().toList())
        }
}
