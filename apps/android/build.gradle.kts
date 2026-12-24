plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.android.library) apply false
    alias(libs.plugins.kotlin.compose) apply false
    alias(libs.plugins.kotlin.jvm) apply false
    alias(libs.plugins.kotlin.serialization) apply false
    alias(libs.plugins.ksp) apply false
    alias(libs.plugins.room) apply false
}

val ktlint = configurations.dependencyScope("ktlint")
val ktlintClasspath =
    configurations.resolvable("ktlintClasspath") {
        extendsFrom(ktlint)
        attributes {
            attribute(Bundling.BUNDLING_ATTRIBUTE, objects.named(Bundling.EXTERNAL))
            attribute(Category.CATEGORY_ATTRIBUTE, objects.named(Category.LIBRARY))
            attribute(Usage.USAGE_ATTRIBUTE, objects.named(Usage.JAVA_RUNTIME))
        }
    }

dependencies {
    ktlint(libs.ktlint.cli)
}

fun registerStyleTask(
    name: String,
    about: String,
    vararg options: String,
) = tasks.register<JavaExec>(name) {
    group = "verification"
    description = about
    classpath = ktlintClasspath.get()
    mainClass = "com.pinterest.ktlint.Main"
    args(*options, "*.kts", "*/*.kts", "*/src/**/*.kt")
}

registerStyleTask("checkStyle", "Checks the Kotlin style.")
registerStyleTask("fixStyle", "Rewrites the Kotlin sources in the project's style.", "--format")
