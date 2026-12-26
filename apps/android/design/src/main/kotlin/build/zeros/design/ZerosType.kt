package build.zeros.design

import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.unit.sp

/** The phone's own typeface in the sizes of the design. */
public object ZerosType {
    public val title: TextStyle = style(size = 18, line = 24, FontWeight.Medium)
    public val body: TextStyle = style(size = 16, line = 24)
    public val label: TextStyle = body.copy(fontWeight = FontWeight.Medium)
    public val text: TextStyle = style(size = 15, line = 20)
    public val small: TextStyle = style(size = 14, line = 20)
    public val smallLabel: TextStyle = small.copy(fontWeight = FontWeight.Medium)
    public val part: TextStyle = style(size = 13, line = 20, FontWeight.Medium)
    public val note: TextStyle = style(size = 13, line = 18)
    public val caption: TextStyle = style(size = 12, line = 16, FontWeight.Medium)

    /** Every line has its full height, the first and the last too, as in the drawings. */
    private fun style(
        size: Int,
        line: Int,
        weight: FontWeight = FontWeight.Normal,
    ) = TextStyle(
        fontSize = size.sp,
        fontWeight = weight,
        lineHeight = line.sp,
        lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None),
    )
}
