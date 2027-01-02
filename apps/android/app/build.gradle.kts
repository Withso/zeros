import com.android.build.api.dsl.ManagedVirtualDevice

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "build.zeros.android"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        applicationId = "build.zeros.android.alpha"
        minSdk = 31
        targetSdk = 37
        // Google Play takes each number once; the workflow that makes the file for it gives the next one.
        versionCode = providers.gradleProperty("buildNumber").map(String::toInt).getOrElse(1)
        versionName = "0.1.0"
        // The public application at the sign-in provider, not a secret.
        buildConfigField("String", "AUTH_CLIENT_ID", "\"client_01MAM3GV9C0SVCZDT4TXZ3MGJ8\"")
        // "false" keeps every message on the phone, should sending have to stop.
        buildConfigField("boolean", "SENDS", "true")
        buildConfigField("boolean", "NEW_SESSION", "true")
        buildConfigField("boolean", "TARGETED_STOP", "true")
        buildConfigField("boolean", "REMOTE", "false")
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        testInstrumentationRunnerArguments["listener"] = "build.zeros.android.SystemStalls"
    }

    buildFeatures { buildConfig = true }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        checkAllWarnings = true
        warningsAsErrors = true
        checkDependencies = true
        lintConfig = file("../lint.xml")
    }

    testOptions {
        managedDevices {
            allDevices {
                create<ManagedVirtualDevice>("android12") {
                    device = "Pixel 6"
                    apiLevel = 31
                    systemImageSource = "aosp"
                }
                create<ManagedVirtualDevice>("android17") {
                    device = "Pixel 9"
                    apiLevel = 37
                    systemImageSource = "aosp"
                    pageAlignment = ManagedVirtualDevice.PageAlignment.FORCE_4KB_PAGES
                }
            }
            groups.create("supported") {
                targetDevices.addAll(allDevices)
            }
        }
    }
}

kotlin {
    compilerOptions {
        allWarningsAsErrors = !providers.gradleProperty("showWarnings").isPresent
        extraWarnings = true
    }
}

dependencies {
    implementation(project(":cloud"))
    implementation(project(":composer"))
    implementation(project(":core"))
    implementation(project(":design"))
    implementation(project(":home"))
    implementation(project(":session"))
    implementation(libs.activity.compose)
    implementation(libs.browser)
    implementation(libs.work.runtime)
    implementation(libs.play.update)
    constraints {
        // Google Play's library brings one from 2018, which mixes up the answers of screens that the app opens.
        implementation(libs.fragment)
    }

    debugImplementation(platform(libs.compose.bom))
    debugImplementation(libs.compose.ui.test.manifest)

    androidTestImplementation(platform(libs.compose.bom))
    androidTestImplementation(libs.androidx.test.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.compose.ui.test.junit4)
}
