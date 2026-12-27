package build.zeros.design

import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.TextMotion
import androidx.compose.ui.unit.sp

/** The phone's own typeface in the sizes of the design. */
public object ZerosType {
    public val title: TextStyle = style(size = 18, line = 24, FontWeight.Medium)
    public val sheetTitle: TextStyle = style(size = 17, line = 24, FontWeight.Medium)

    /** A title with a second line below it. */
    public val barTitle: TextStyle = style(size = 16, line = 22, FontWeight.Medium)
    public val body: TextStyle = style(size = 16, line = 24)
    public val label: TextStyle = body.copy(fontWeight = FontWeight.Medium)
    public val text: TextStyle = style(size = 15, line = 20)
    public val small: TextStyle = style(size = 14, line = 20)
    public val smallLabel: TextStyle = small.copy(fontWeight = FontWeight.Medium)
    public val part: TextStyle = style(size = 13, line = 20, FontWeight.Medium)
    public val note: TextStyle = style(size = 13, line = 18)
    public val caption: TextStyle = style(size = 12, line = 16, FontWeight.Medium)

    /** For code only. The licence of the typeface lies in this part's assets, so every copy of the app carries it. */
    public val mono: FontFamily = FontFamily(Font(R.font.geist_mono))
    public val code: TextStyle =
        style(size = 12.5, line = 20).copy(fontFamily = mono, fontFeatureSettings = EACH_LETTER)

    /** Without it `==` and `->` become one sign. */
    public const val EACH_LETTER: String = "\"liga\" 0, \"calt\" 0"

    /**
     * Every line has its full height, the first and the last too, as in the drawings. Letters stand where they belong and
     * not on the nearest pixel, or words come out narrower than drawn.
     */
    private fun style(
        size: Number,
        line: Int,
        weight: FontWeight = FontWeight.Normal,
    ) = TextStyle(
        fontSize = size.toDouble().sp,
        fontWeight = weight,
        lineHeight = line.sp,
        lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None),
        textMotion = TextMotion.Animated,
    )
}
