package build.zeros.session.chat

import build.zeros.core.turns.Asked
import build.zeros.core.turns.Attachment

/** What a person can do in a chat. */
public interface ChatActions : ChatRequests {
    public fun openWeb(url: String): Unit = Unit

    public fun loadOlder()

    public fun tryAgain()

    /** Shows what the agent did, or does, as a sheet. */
    public fun openGroup(id: String)

    /** Shows a plan that was decided. */
    public fun openPlan(id: String)

    public fun open(
        asked: Asked,
        attachment: Attachment,
    )

    public fun copy(text: String)

    public fun share(text: String)

    /** Shows the small print of the turn that ends with [turn]. */
    public fun showDetails(turn: String)
}
