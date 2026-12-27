package build.zeros.design

import androidx.compose.ui.graphics.Color

/** The dark colors of `styles/tokens`, under the names used there. */
public object ZerosColors {
    public val bg1: Color = Color(0xFF141414)
    public val bg2: Color = Color(0xFF212121)
    public val bg3: Color = Color(0xFF1C1C1C)
    public val bg4: Color = Color(0xFF3D3D3D)
    public val bg5: Color = Color(0xFF5E5E5E)
    public val fg1: Color = Color(0xFFEBEBEB)
    public val fg2: Color = Color(0xFFA0A0A0)
    public val fg3: Color = Color(0xFF888888)
    public val border1: Color = Color(0xFF242424)
    public val border2: Color = Color(0xFF2E2E2E)
    public val border3: Color = Color(0xFF444444)
    public val border4: Color = Color(0xFF575757)
    public val composerBorder: Color = Color(0xFF323232)
    public val selectedBg: Color = Color(0xFF2B2B2B)
    public val primaryButtonFg: Color = Color(0xFF0D0D0D)
    public val accent: Color = Color(0xFF4489FF)
    public val accentText: Color = Color(0xFF6FA7EE)
    public val accentBg: Color = Color(0xFF15273E)
    public val greenText: Color = Color(0xFF6CC581)
    public val greenBg: Color = Color(0xFF152D1A)
    public val yellowText: Color = Color(0xFFDEB95C)
    public val yellowBg: Color = Color(0xFF32270C)
    public val orangeText: Color = Color(0xFFE39A63)
    public val violetText: Color = Color(0xFFB093E5)
    public val violetBg: Color = Color(0xFF2A2139)
    public val redText: Color = Color(0xFFE97873)
    public val redBg: Color = Color(0xFF391918)
    public val redOnBg: Color = Color(0xFFFEBAB4)
    public val diffAddition: Color = Color(0xFF4ADE80)
    public val diffDeletion: Color = Color(0xFFF87272)

    /** The grounds of a changed line. The words on them keep their own colors. */
    public val diffAdditionBg: Color = diffAddition.copy(alpha = 0.09f)
    public val diffDeletionBg: Color = diffDeletion.copy(alpha = 0.09f)
}
