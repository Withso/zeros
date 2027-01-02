import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.serialization)
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin {
    explicitApi()
    compilerOptions {
        allWarningsAsErrors = !providers.gradleProperty("showWarnings").isPresent
        extraWarnings = true
        jvmTarget = JvmTarget.JVM_17
    }
}

// Android 12 has only parts of the Java library newer than 8, and lint doesn't look for that in plain Kotlin.
tasks.compileJava {
    sourceCompatibility = "1.8"
    targetCompatibility = "1.8"
}
tasks.compileKotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
        freeCompilerArgs.add("-Xjdk-release=8")
    }
}

dependencies {
    api(libs.coroutines.core)
    api(libs.serialization.json)
    implementation(libs.tink.android)
    implementation(libs.commonmark)
    implementation(libs.commonmark.autolink)
    implementation(libs.commonmark.strikethrough)
    implementation(libs.commonmark.tables)
    implementation(libs.commonmark.task.lists)

    testImplementation(platform(libs.junit.bom))
    testImplementation(libs.coroutines.test)
    testImplementation(libs.kotlin.test.junit5)
    testRuntimeOnly(libs.junit.platform.launcher)
}

val fixtures = layout.settingsDirectory.dir("../ios/Tests/ZerosCoreTests/Fixtures")

/** Of the Mac and the server. The tests compare them with what the phone knows. */
val rules =
    files(
        layout.settingsDirectory.file("../../packages/protocol/src/attachment-policy.ts"),
        layout.settingsDirectory.file("../../packages/protocol/src/builtin-commands.ts"),
        layout.settingsDirectory.file("../../packages/protocol/src/cloud-v2-prompts.ts"),
        layout.settingsDirectory.file("../../apps/desktop/src/renderer/features/agent/composer-editor/long-paste.ts"),
    )

tasks.test {
    useJUnitPlatform()
    inputs.dir(fixtures).withPropertyName("fixtures").withPathSensitivity(PathSensitivity.RELATIVE)
    systemProperty("zeros.fixtures", fixtures.asFile.path)
    inputs.files(rules).withPropertyName("rules").withPathSensitivity(PathSensitivity.NONE)
    systemProperty("zeros.rules", rules.asPath)
}

tasks.register<JavaExec>("relayInterop") {
    group = "verification"
    classpath = sourceSets.test.get().runtimeClasspath
    mainClass = "build.zeros.core.relay.RelayInteropKt"
    args(providers.gradleProperty("relayRoot").getOrElse(""), rootProject.file("tools/relay-host.mjs"))
}
