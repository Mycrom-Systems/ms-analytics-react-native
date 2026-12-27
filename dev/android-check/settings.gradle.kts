// A throwaway project that only compiles the package's Kotlin against React Native, for the test workflow. It isn't
// part of what apps install.
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "android-check"
