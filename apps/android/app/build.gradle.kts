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
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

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
    implementation(project(":design"))
    implementation(libs.activity.compose)

    androidTestImplementation(project(":cloud"))
    androidTestImplementation(platform(libs.compose.bom))
    androidTestImplementation(libs.androidx.test.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.compose.ui.test.junit4)
}
