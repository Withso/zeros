package build.zeros.design

import androidx.compose.ui.graphics.Color
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.double
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import kotlin.math.roundToInt
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals

class ZerosColorsTest {
    private val palette =
        with(ZerosColors) {
            mapOf(
                "bg1" to bg1,
                "bg2" to bg2,
                "bg3" to bg3,
                "bg4" to bg4,
                "bg5" to bg5,
                "fg1" to fg1,
                "fg2" to fg2,
                "fg3" to fg3,
                "border1" to border1,
                "border2" to border2,
                "border3" to border3,
                "border4" to border4,
                "composer-border" to composerBorder,
                "selected-bg" to selectedBg,
                "primary-button-fg" to primaryButtonFg,
                "accent" to accent,
                "accent-text" to accentText,
                "accent-bg" to accentBg,
                "green-text" to greenText,
                "green-bg" to greenBg,
                "yellow-text" to yellowText,
                "yellow-bg" to yellowBg,
                "orange-text" to orangeText,
                "violet-text" to violetText,
                "violet-bg" to violetBg,
                "red-text" to redText,
                "red-bg" to redBg,
                "red-on-bg" to redOnBg,
                "diff-addition" to diffAddition,
                "diff-deletion" to diffDeletion,
            )
        }

    private val tokens =
        Json
            .parseToJsonElement(File(checkNotNull(System.getProperty("zeros.tokens"))).readText())
            .jsonObject
            .getValue("tokens")
            .jsonObject

    @Test
    fun `colors equal the design tokens`() {
        assertEquals(palette.keys.associateWith { hex(token(it)) }, palette.mapValues { hex(it.value) })
    }

    @Test
    fun `the color behind the first frame equals the app's background`() {
        val resources = File("src/main/res/values/colors.xml").readText()

        assertContains(resources, """<color name="bg1">${hex(ZerosColors.bg1)}</color>""")
    }

    @Test
    fun `no Material color is left in the theme`() {
        val roles = Regex("""(\w+)=(Color\([^)]*\))""").findAll(ZerosColorScheme.toString()).toList()
        val allowed = palette.values.map(Color::toString)

        assertEquals(emptyList(), roles.map { it.value }.filterNot { it.substringAfter('=') in allowed })
        assertContains(roles.map { it.groupValues[1] }, "surfaceContainerLowest")
    }

    private fun token(name: String): Color {
        var value = tokens.getValue(name).jsonObject.getValue("\$value")
        while (value is JsonPrimitive) {
            val target = value.content.removeSurrounding("{tokens.", "}")
            value = tokens.getValue(target).jsonObject.getValue("\$value")
        }
        val (hue, saturation, lightness) =
            (value as JsonObject).getValue("components").jsonArray.map {
                it.jsonPrimitive.double.toFloat()
            }
        return Color.hsl(hue, saturation / 100, lightness / 100)
    }

    private fun hex(color: Color): String =
        listOf(color.red, color.green, color.blue).joinToString("", prefix = "#") {
            "%02X".format((it * 255).roundToInt())
        }
}
