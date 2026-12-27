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

    /** The pure color that the middle comes closest to. */
    private fun middle(picture: Bitmap): Int {
        val color = picture[picture.width / 2, picture.height / 2]
        return listOf(Color.RED, Color.GREEN, Color.BLUE).maxBy {
            Color.red(color) * Color.red(it) + Color.green(color) * Color.green(it) + Color.blue(color) * Color.blue(it)
        }
    }
}

/** One second each of red, blue and green. */
private const val FILM =
    "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMCbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAC7gAAQAAAQAA" +
        "AAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAA" +
        "AlF0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAC7gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAA" +
        "AAAAAAAAAAAAAABAAAAAAEAAAAAwAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAu4AAAAAAABAAAAAAHJbWRpYQAAACBtZGhk" +
        "AAAAAAAAAAAAAAAAAABAAAAAwABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABdG1p" +
        "bmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAATRzdGJsAAAAuHN0c2QA" +
        "AAAAAAAAAQAAAKhhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAMABIAAAASAAAAAAAAAABDExhdmMgbGlieDI2NAAAAAAA" +
        "AAAAAAAAAAAAAAAAAAAAGP//AAAALmF2Y0MBQsAK/+EAFmdCwArcR7ARAAADAAEAAAMABA8SJ4ABAAVozg8sgAAAABBwYXNwAAAA" +
        "AQAAAAEAAAAUYnRydAAAAAAAAAh6AAAIegAAABhzdHRzAAAAAAAAAAEAAAAGAAAgAAAAABxzdHNjAAAAAAAAAAEAAAABAAAABgAA" +
        "AAEAAAAsc3RzegAAAAAAAAAAAAAABgAAAoMAAAAhAAAAJAAAACQAAAAhAAAAIQAAABRzdGNvAAAAAAAAAAEAAAMyAAAAPXVkdGEA" +
        "AAA1bWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAIaWxzdAAAAAhmcmVlAAADNm1kYXQAAAJeBgX/" +
        "/1rcRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY0IHIzMTA4IDMxZTE5ZjkgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0g" +
        "Q29weWxlZnQgMjAwMy0yMDIzIC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MCBy" +
        "ZWY9MSBkZWJsb2NrPTE6MDowIGFuYWx5c2U9MHgxOjB4MTExIG1lPWhleCBzdWJtZT03IHBzeT0xIHBzeV9yZD0xLjAwOjAuMDAg" +
        "bWl4ZWRfcmVmPTAgbWVfcmFuZ2U9MTYgY2hyb21hX21lPTEgdHJlbGxpcz0xIDh4OGRjdD0wIGNxbT0wIGRlYWR6b25lPTIxLDEx" +
        "IGZhc3RfcHNraXA9MSBjaHJvbWFfcXBfb2Zmc2V0PS0yIHRocmVhZHM9MSBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJl" +
        "YWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgY29uc3RyYWluZWRfaW50cmE9MCBiZnJh" +
        "bWVzPTAgd2VpZ2h0cD0wIGtleWludD0xIGtleWludF9taW49MSBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmM9Y3JmIG1i" +
        "dHJlZT0wIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4w" +
        "MACAAAAAHWWIhAS8RigACovHAAEo2OAAL60nJyddddddddeAAAAAHWWIggF/EYoAAyixwABOhjgADYNJycnXXXXXXXXgAAAAIGWI" +
        "hAX///8EUUAAUOfHAAGwaOAAI0MnJyddddddddeAAAAAIGWIggF////BFFAAFDnxwABsGjgACNDJycnXXXXXXXXgAAAAHWWIhAX8" +
        "RigACaJHAAFzmOAAMnMnJyddddddddeAAAAAHWWIggF/EYoAAmiRwABc5jgADJzJycnXXXXXXXXg"
