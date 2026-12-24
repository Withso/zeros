package build.zeros.android

import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onRoot
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.design.ZerosColors
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class LaunchTest {
    @get:Rule
    val compose = createAndroidComposeRule<MainActivity>()

    @Test
    fun opensOnTheMarkOverTheAppsBackground() {
        compose.onNodeWithContentDescription("Zeros Alpha").assertIsDisplayed()

        val picture = compose.onRoot().captureToImage()
        assertEquals(ZerosColors.bg1, picture.toPixelMap()[0, picture.height / 2])
        Screenshots.save(picture.asAndroidBitmap(), "launch")
    }
}
