package build.zeros.core.link

/** What the workspace said on this connection that is still true, for a screen that comes later. */
internal class LinkMemory {
    private var ready: LinkFrame? = null
    private val sessions = LinkedHashMap<String, LinkFrame>()
    private val asks = LinkedHashMap<String, LinkFrame>()

    val frames: List<LinkFrame> get() = listOfNotNull(ready) + sessions.values + asks.values

    fun note(frame: LinkFrame) {
        when (frame.type) {
            LinkProtocol.READY -> {
                clear()
                ready = frame
            }

            LinkProtocol.LOADED -> {
                frame.fields.text("chatId")?.let { sessions[it] = frame }
            }

            in LinkProtocol.asks -> {
                frame.askId?.let { asks[it] = frame }
            }

            in LinkProtocol.settled -> {
                frame.askId?.let(asks::remove)
            }
        }
    }

    fun clear() {
        ready = null
        sessions.clear()
        asks.clear()
    }

    private val LinkFrame.askId: String? get() = fields.text("questionId") ?: fields.text("permissionId")
}
