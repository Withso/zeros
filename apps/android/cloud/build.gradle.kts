plugins {
    alias(libs.plugins.android.library)
}

android {
    namespace = "build.zeros.cloud"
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
    implementation(libs.okhttp)

    testImplementation(platform(libs.junit.bom))
    testImplementation(libs.coroutines.test)
    testImplementation(libs.kotlin.test.junit5)
    testImplementation(libs.mockwebserver)
    testRuntimeOnly(libs.junit.platform.launcher)
}

tasks.withType<Test>().configureEach {
    useJUnitPlatform()
}
