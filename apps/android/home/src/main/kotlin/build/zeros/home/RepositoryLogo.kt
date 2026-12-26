package build.zeros.home

import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.core.home.RepositoryIcon
import build.zeros.design.ZerosColors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** The icons of the repositories on screen, with every picture decoded once. */
internal class RepositoryLogos(
    private val icons: State<Map<String, RepositoryIcon>>,
    private val scope: CoroutineScope,
    val look: (String) -> Unit,
) {
    private val begun = mutableSetOf<RepositoryIcon.Picture>()
    private val pictures = mutableStateMapOf<RepositoryIcon.Picture, ImageBitmap?>()

    fun icon(repository: String): RepositoryIcon? = icons.value[repository.lowercase()]

    /** Null until it is decoded, and for a file that isn't a picture. */
    fun drawn(picture: RepositoryIcon.Picture): ImageBitmap? = pictures[picture]

    fun decode(picture: RepositoryIcon.Picture) {
        if (begun.add(picture)) {
            scope.launch { pictures[picture] = withContext(Dispatchers.Default) { small(picture.bytes) } }
        }
    }
}

internal val LocalRepositoryLogos = staticCompositionLocalOf<RepositoryLogos> { error("No logos here") }

/** A repository's icon on its tile, or its first letter where it has none, as on the Mac. */
@Composable
internal fun RepositoryLogo(
    repository: String,
    modifier: Modifier = Modifier,
    size: Dp = 20.dp,
    alpha: Float = 1f,
) {
    val logos = LocalRepositoryLogos.current
    val icon = logos.icon(repository)
    val picture = (icon as? RepositoryIcon.Picture)?.let(logos::drawn)
    val shape = RoundedCornerShape(size * .28f)
    LaunchedEffect(logos, repository) { logos.look(repository) }
    LaunchedEffect(logos, icon) { if (icon is RepositoryIcon.Picture) logos.decode(icon) }
    Box(
        modifier
            .size(size)
            .alpha(alpha)
            .clip(shape)
            .background(ZerosColors.bg4)
            .clearAndSetSemantics {},
        contentAlignment = Alignment.Center,
    ) {
        val symbol = (icon as? RepositoryIcon.Symbol)?.let { SYMBOLS[it.name] }
        when {
            picture != null -> {
                // A dark picture keeps an edge on the dark page. On a light one it can't be seen.
                Image(picture, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                Box(Modifier.fillMaxSize().border(1.dp, Color.White.copy(alpha = .2f), shape))
            }

            symbol != null -> {
                Icon(painterResource(symbol), null, Modifier.size(size * .83f), ZerosColors.fg2)
            }

            icon is RepositoryIcon.Emoji -> {
                Letter(icon.text, size * .7f)
            }

            else -> {
                Letter(
                    repository.repositoryName
                        .take(1)
                        .lowercase()
                        .ifEmpty { "·" },
                    size * .55f,
                    FontWeight.Bold,
                )
            }
        }
    }
}

/** It belongs to the tile, so it doesn't grow with the phone's text size. */
@Composable
private fun Letter(
    text: String,
    size: Dp,
    weight: FontWeight = FontWeight.Normal,
) {
    val fontSize = with(LocalDensity.current) { size.toSp() }
    Text(text, color = ZerosColors.fg2, style = TextStyle(fontSize = fontSize, fontWeight = weight))
}

/** A picture not much larger than any tile, whatever the file says its size is. */
private fun small(bytes: ByteArray): ImageBitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    val side = minOf(bounds.outWidth, bounds.outHeight)
    val long = maxOf(bounds.outWidth, bounds.outHeight)
    if (side <= 0 || long > side * MAX_RATIO || side.toLong() * long > MAX_PIXELS) return null
    var sample = 1
    while (side / (sample * 2) >= MIN_SIDE) sample *= 2
    val options = BitmapFactory.Options().apply { inSampleSize = sample }
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)?.asImageBitmap()
}

/** Enough for a tile of 36 on any screen. */
private const val MIN_SIDE = 144

/** A strip longer than this would stay large however much it is made smaller. */
private const val MAX_RATIO = 8

/** Some files need the memory of the whole picture before it is made smaller. */
private const val MAX_PIXELS = 16_000_000L

private val SYMBOLS =
    mapOf(
        "app-window" to R.drawable.symbol_app_window,
        "atom" to R.drawable.symbol_atom,
        "bird" to R.drawable.symbol_bird,
        "book-open" to R.drawable.symbol_book_open,
        "box" to R.drawable.symbol_box,
        "brain" to R.drawable.symbol_brain,
        "briefcase-business" to R.drawable.symbol_briefcase_business,
        "bug" to R.drawable.symbol_bug,
        "chart-no-axes-combined" to R.drawable.symbol_chart_no_axes_combined,
        "chef-hat" to R.drawable.symbol_chef_hat,
        "circle-dollar-sign" to R.drawable.symbol_circle_dollar_sign,
        "cloud" to R.drawable.symbol_cloud,
        "code-2" to R.drawable.symbol_code_2,
        "coffee" to R.drawable.symbol_coffee,
        "compass" to R.drawable.symbol_compass,
        "crown" to R.drawable.symbol_crown,
        "database" to R.drawable.symbol_database,
        "folder" to R.drawable.symbol_folder,
        "gem" to R.drawable.symbol_gem,
        "globe-2" to R.drawable.symbol_globe_2,
        "heart" to R.drawable.symbol_heart,
        "house" to R.drawable.symbol_house,
        "layers-3" to R.drawable.symbol_layers_3,
        "leaf" to R.drawable.symbol_leaf,
        "lightbulb" to R.drawable.symbol_lightbulb,
        "package" to R.drawable.symbol_package,
        "palette" to R.drawable.symbol_palette,
        "rocket" to R.drawable.symbol_rocket,
        "server" to R.drawable.symbol_server,
        "shield" to R.drawable.symbol_shield,
        "sparkles" to R.drawable.symbol_sparkles,
        "terminal" to R.drawable.symbol_terminal,
        "wand-sparkles" to R.drawable.symbol_wand_sparkles,
        "wrench" to R.drawable.symbol_wrench,
        "zap" to R.drawable.symbol_zap,
    )
