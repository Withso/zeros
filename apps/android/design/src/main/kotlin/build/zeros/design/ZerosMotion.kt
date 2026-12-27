package build.zeros.design

import androidx.compose.animation.core.FiniteAnimationSpec
import androidx.compose.animation.core.spring

public object ZerosMotion {
    /**
     * For parts that make room for others, or take it, in about 200 ms. It can turn back halfway and never goes too far.
     * Parts that move together all use this one. It ends so close to its end that nothing is seen to jump there.
     */
    public val room: FiniteAnimationSpec<Float> = spring(stiffness = 900f, visibilityThreshold = .001f)
}
