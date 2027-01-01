package build.zeros.session.newchat

import build.zeros.composer.AgentLook
import build.zeros.core.above.DeskEvent
import build.zeros.core.send.ChatSender
import build.zeros.core.send.PermissionMode
import build.zeros.core.send.SendResult
import build.zeros.core.send.choice
import build.zeros.core.send.message
import build.zeros.core.send.options

/** Keep the ticket and the agent of the approval, even if another chat opens before delivery. */
internal class ApprovedPlan(
    plan: DeskEvent.NewChat,
    agents: AgentLook?,
) {
    private val id = plan.content.id
    private val first = plan.options ?: agents?.choice?.options
    private val options = first?.copy(permissionMode = PermissionMode.FullAccess, speed = null)
    private val offered = agents?.offered?.options?.offered
    val message = plan.content.message.copy(choice = options?.choice)

    suspend fun send(
        sender: ChatSender,
        root: String?,
    ): Boolean {
        val selected = options ?: return false
        if (offered?.any { it.id == selected.choice.agent } != true) return false
        return sender.send(message.message(root), selected, id = id) is SendResult.Saved
    }
}
