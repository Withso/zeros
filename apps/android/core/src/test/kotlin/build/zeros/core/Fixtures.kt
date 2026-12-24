package build.zeros.core

import kotlinx.serialization.json.JsonElement
import java.io.File

/** The recorded replies the iPhone app is tested with, so both apps read the server the same way. */
internal object Fixtures {
    private val directory = File(System.getProperty("zeros.fixtures"))

    fun text(name: String): String = directory.resolve("$name.json").readText()

    fun json(name: String): JsonElement = WireJson.parseToJsonElement(text(name))

    inline fun <reified T> read(name: String): T = WireJson.decodeFromString(text(name))
}
