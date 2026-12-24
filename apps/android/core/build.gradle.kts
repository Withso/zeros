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

dependencies {
    api(libs.serialization.json)

    testImplementation(platform(libs.junit.bom))
    testImplementation(libs.kotlin.test.junit5)
    testRuntimeOnly(libs.junit.platform.launcher)
}

val fixtures = layout.settingsDirectory.dir("../ios/Tests/ZerosCoreTests/Fixtures")

tasks.test {
    useJUnitPlatform()
    inputs.dir(fixtures).withPropertyName("fixtures").withPathSensitivity(PathSensitivity.RELATIVE)
    systemProperty("zeros.fixtures", fixtures.asFile.path)
}
