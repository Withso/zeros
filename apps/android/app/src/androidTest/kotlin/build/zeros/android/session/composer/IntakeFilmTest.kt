package build.zeros.android.session.composer

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.os.Build
import android.util.Base64
import androidx.core.graphics.get
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.composer.intake.Intake
import build.zeros.core.composer.TileContent
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Films, for which only a real Android has the eyes: frames 16 and 38. */
@RunWith(AndroidJUnit4::class)
class IntakeFilmTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val home = context.cacheDir.resolve("intake-film-test")
    private val other = OtherApp(home.resolve("other"))
    private val intake = Intake(context, home.resolve("attachments"), TestRules, other.resolver)

    @Before
    fun needsARealAndroid() = assumeTrue(Build.FINGERPRINT != "robolectric")

    @After
    fun clean() {
        home.deleteRecursively()
    }

    @Test
    fun aFilmShowsItsFirstPictureAndItsLength() =
        runBlocking {
            val source = other.offer(Base64.decode(FILM, Base64.DEFAULT), "steps.mp4", "video/mp4")
            val film = intake.bring(intake.look(listOf(source)).single())
            val content = film.content as TileContent.File
            assertEquals(3, content.seconds)
            assertEquals(Color.RED, middle(BitmapFactory.decodeFile(content.preview)))

            val pictures = intake.pictures(film).map { it.content as TileContent.File }
            val colors = pictures.map { middle(BitmapFactory.decodeFile(it.place)) }
            assertEquals(
                "one of every color, in their order",
                listOf(Color.RED, Color.BLUE, Color.GREEN),
                colors.distinct(),
            )
            assertEquals(List(pictures.size) { "steps-frame-${it + 1}.jpg" }, pictures.map { it.name })
        }

    @Test
    fun aFilmThatCantBePlayedIsStillAFile() =
        runBlocking {
            val source = other.offer("no film".encodeToByteArray(), "broken.mp4", "video/mp4")
            val film = intake.bring(intake.look(listOf(source)).single())
            assertEquals(null, (film.content as TileContent.File).preview)
            assertEquals(emptyList<Any>(), intake.pictures(film))
        }

    @Test
    fun aFullPhoneMakesNoPicturesOfIt() =
        runBlocking {
            val source = other.offer(Base64.decode(FILM, Base64.DEFAULT), "steps.mp4", "video/mp4")
            val film = intake.bring(intake.look(listOf(source)).single())
            val full = home.resolve("full").apply { writeText("Nothing can be written here") }
            assertEquals(emptyList<Any>(), Intake(context, full, TestRules, other.resolver).pictures(film))
        }

    /** The pure color that the middle comes closest to. */
    private fun middle(picture: Bitmap): Int {
        val color = picture[picture.width / 2, picture.height / 2]
        return listOf(Color.RED, Color.GREEN, Color.BLUE).maxBy {
            Color.red(color) * Color.red(it) + Color.green(color) * Color.green(it) + Color.blue(color) * Color.blue(it)
        }
    }
}

/**
 * One second each of red, blue and green, with 30 pictures a second as from a phone: Android's own decoder can be some
 * pictures late.
 */
internal const val FILM =
    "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"
