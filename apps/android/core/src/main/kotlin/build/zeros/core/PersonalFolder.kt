package build.zeros.core

/** The folders in the phone's cache that hold something of the person. Signing out empties each of them. */
public enum class PersonalFolder(
    public val path: String,
) {
    /** What was given to another app. */
    Shared("shared"),

    /** What the camera took for a message. */
    Camera("camera"),
}
