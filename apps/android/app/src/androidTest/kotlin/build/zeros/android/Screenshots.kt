package build.zeros.android

import android.graphics.Bitmap
import android.os.Build
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File

/** Pictures the build collects from the emulator, for comparing screens with the design boards. */
internal object Screenshots {
    fun save(
        picture: Bitmap,
        name: String,
    ) {
        // Android Studio runs a test without this folder.
        val folder = InstrumentationRegistry.getArguments().getString("additionalTestOutputDir") ?: return
        File(folder, "android-${Build.VERSION.RELEASE}-$name.png").outputStream().use {
            picture.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }
}
