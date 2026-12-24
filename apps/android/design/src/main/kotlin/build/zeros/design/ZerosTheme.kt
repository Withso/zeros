package build.zeros.design

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable

/** Every role is set, because a role left out would show Material's own violet. */
internal val ZerosColorScheme =
    with(ZerosColors) {
        darkColorScheme(
            primary = fg1,
            onPrimary = bg1,
            primaryContainer = bg4,
            onPrimaryContainer = fg1,
            inversePrimary = bg4,
            secondary = fg2,
            onSecondary = bg1,
            secondaryContainer = bg4,
            onSecondaryContainer = fg1,
            tertiary = fg2,
            onTertiary = bg1,
            tertiaryContainer = bg4,
            onTertiaryContainer = fg1,
            background = bg1,
            onBackground = fg1,
            surface = bg1,
            onSurface = fg1,
            surfaceVariant = bg2,
            onSurfaceVariant = fg2,
            surfaceTint = bg1,
            inverseSurface = fg1,
            inverseOnSurface = bg1,
            error = redText,
            onError = bg1,
            errorContainer = redBg,
            onErrorContainer = redOnBg,
            outline = border3,
            outlineVariant = border1,
            scrim = bg1,
            surfaceBright = bg4,
            surfaceDim = bg1,
            surfaceContainer = bg2,
            surfaceContainerHigh = bg2,
            surfaceContainerHighest = bg4,
            surfaceContainerLow = bg3,
            surfaceContainerLowest = bg1,
            primaryFixed = fg1,
            primaryFixedDim = fg2,
            onPrimaryFixed = bg1,
            onPrimaryFixedVariant = bg4,
            secondaryFixed = fg1,
            secondaryFixedDim = fg2,
            onSecondaryFixed = bg1,
            onSecondaryFixedVariant = bg4,
            tertiaryFixed = fg1,
            tertiaryFixedDim = fg2,
            onTertiaryFixed = bg1,
            onTertiaryFixedVariant = bg4,
        )
    }

/** Dark in every system setting: a light look has not been designed for the phone yet. */
@Composable
public fun ZerosTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = ZerosColorScheme, content = content)
}
