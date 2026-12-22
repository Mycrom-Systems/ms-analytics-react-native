// See settings.gradle.kts. The React Native version is the oldest one the package is checked against.
plugins {
    id("com.android.library") version "8.7.3"
    kotlin("android") version "2.1.0"
}

android {
    namespace = "com.metricsensei.analytics.reactnative"
    compileSdk = 35
    defaultConfig { minSdk = 24 }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    sourceSets["main"].java.srcDir("../../android/src/main/java")
    testOptions { unitTests.isIncludeAndroidResources = true }
}

dependencies {
    compileOnly("com.facebook.react:react-android:0.76.5")
    testImplementation("com.facebook.react:react-android:0.76.5")
    testImplementation("junit:junit:4.13.2")
    // Real Views on the JVM, for the screen walk.
    testImplementation("org.robolectric:robolectric:4.14.1")
}
