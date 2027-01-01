plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "build.zeros.home"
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
    api(project(":core"))
    implementation(project(":design"))
    implementation(project(":composer"))
    implementation(libs.activity.compose)
}
