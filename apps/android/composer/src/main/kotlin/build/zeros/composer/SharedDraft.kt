package build.zeros.composer

import build.zeros.composer.intake.Received
import build.zeros.composer.share.followedBy
import build.zeros.core.composer.Draft
import build.zeros.core.composer.add
import kotlinx.coroutines.coroutineScope

/** Copy into phone storage first so a restored share can't append half of its contents twice. */
public suspend fun Composers.copyShare(received: Received): Draft {
    val target =
        object : TileDraft {
            override var now = Draft()

            override fun change(change: (Draft) -> Draft) {
                now = change(now)
            }
        }
    coroutineScope {
        Attaching(target, intake, this).take(received) { text ->
            target.change { it.copy(words = it.words.followedBy(text)) }
        }
    }
    return target.now
}

public fun Draft.withShare(shared: Draft): Draft {
    val added = add(shared.tiles).draft
    return if (shared.words.isBlank) added else added.copy(words = words.followedBy(shared.words))
}
