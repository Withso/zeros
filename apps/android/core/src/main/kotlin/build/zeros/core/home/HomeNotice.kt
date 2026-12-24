package build.zeros.core.home

/** How the app hears of changes. */
public enum class Connection {
    Live,

    /** The phone has a network, but the live connection has been gone for more than a few seconds. */
    Reconnecting,

    /** The phone has no network. */
    Offline,
}

/** The small pill above Home's list, which says one thing at a time: the first that is true, in this order. */
public enum class HomeNotice {
    /** The list is from the last time. */
    Offline,

    /** The rows keep their last state. */
    Reconnecting,

    /** The server didn't answer, and the list is from the last time. */
    NotUpToDate,

    /** The person reads here and can't start a workspace. */
    ViewOnly,
    ;

    public companion object {
        /** Without a list only [ViewOnly] is said: what is missing then has a screen of its own. */
        public fun of(
            state: HomeState,
            connection: Connection,
            isViewOnly: Boolean,
        ): HomeNotice? {
            val hasList = state.content != HomeContent.Loading && state.content != HomeContent.Unavailable
            return when {
                hasList && connection == Connection.Offline -> Offline
                hasList && connection == Connection.Reconnecting -> Reconnecting
                hasList && state.isMissed -> NotUpToDate
                isViewOnly && state.content != HomeContent.Unavailable -> ViewOnly
                else -> null
            }
        }
    }
}
