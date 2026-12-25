plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "build.zeros.design"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        minSdk = 31
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        checkAllWarnings = true
        warningsAsErrors = true
        lintConfig = file("../lint.xml")
    }
}

kotlin {
    explicitApi()
    compilerOptions {
        allWarningsAsErrors = !providers.gradleProperty("showWarnings").isPresent
        extraWarnings = true
    }
}

dependencies {
    api(platform(libs.compose.bom))
    api(libs.compose.material3)
    implementation(libs.activity.compose)

    testImplementation(platform(libs.junit.bom))
    testImplementation(libs.kotlin.test.junit5)
    testImplementation(libs.serialization.json)
    testRuntimeOnly(libs.junit.platform.launcher)
}

val tokens = layout.settingsDirectory.file("../../styles/tokens/base.tokens.json")
val puzzles = layout.settingsDirectory.file("../ios/AppTests/PuzzleVectors.json")

tasks.withType<Test>().configureEach {
    useJUnitPlatform()
    inputs.file(tokens).withPropertyName("tokens").withPathSensitivity(PathSensitivity.NONE)
    inputs
        .file(
            "src/main/res/values/colors.xml",
        ).withPropertyName("splashColor")
        .withPathSensitivity(PathSensitivity.NONE)
    inputs.file(puzzles).withPropertyName("puzzles").withPathSensitivity(PathSensitivity.NONE)
    systemProperty("zeros.tokens", tokens.asFile.path)
    systemProperty("zeros.puzzles", puzzles.asFile.path)
}
