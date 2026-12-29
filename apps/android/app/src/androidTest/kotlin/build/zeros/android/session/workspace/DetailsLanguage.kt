package build.zeros.android.session.workspace

import android.content.res.Configuration
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import org.junit.rules.ExternalResource
import java.util.Locale

/**
 * Sets the size of the text and the form of dates and times for the whole activity, whatever the phone is set to. A
 * dialog is a window of its own and takes them from there, not from the screen behind it.
 */
internal class DetailsLanguage(
    private val compose: AndroidComposeTestRule<*, out ComponentActivity>,
    private val fontScale: Float = DRAWN_TEXT,
    private val language: String = "en-IL",
) : ExternalResource() {
    private var before: Configuration? = null

    override fun before() {
        before = Configuration(compose.activity.resources.configuration)
        use(fontScale, language)
    }

    fun use(
        fontScale: Float = this.fontScale,
        language: String = this.language,
    ) = update { now ->
        Configuration(now).apply {
            setLocale(Locale.forLanguageTag(language))
            this.fontScale = fontScale
        }
    }

    override fun after() {
        update { before ?: it }
    }

    @Suppress("DEPRECATION")
    private fun update(change: (Configuration) -> Configuration) =
        compose.runOnUiThread {
            with(compose.activity.resources) { updateConfiguration(change(configuration), displayMetrics) }
        }
}
