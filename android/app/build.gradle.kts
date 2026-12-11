plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.erii.remote"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.erii.remote"
        minSdk = 24
        targetSdk = 34
        versionCode = 220
        versionName = "2.2.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // Sign release APK with debug key so CI-built APKs are directly installable on Android devices
            signingConfig = signingConfigs.getByName("debug")
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.12.0")
    implementation("androidx.appcompat:appcompat:1.6.1")
}
