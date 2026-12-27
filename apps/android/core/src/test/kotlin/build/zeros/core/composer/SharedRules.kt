package build.zeros.core.composer

import java.io.File

/** The rules in the code of the Mac and the server, by the names of their files. */
internal object SharedRules {
    private val files = System.getProperty("zeros.rules").split(File.pathSeparator).map(::File)

    fun read(name: String): String = files.single { it.name == name }.readText()
}
