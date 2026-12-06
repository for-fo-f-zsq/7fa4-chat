// 7FA4 Chat Android 壳（A1：纯 Kotlin/WebView，不含 Tauri）。
// 结构见 docs/android-design.md §4：android/ 是独立 Gradle 工程，Rust 侧为
// crates/7fa4-android-jni（cdylib libchat7fa4_core.so，产物拷到 app/src/main/jniLibs/）。
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    // 本机 ~/.gradle/init.gradle 会为 allprojects 注入阿里云镜像仓库；
    // 用 PREFER_PROJECT 让这些镜像生效（FAIL_ON_PROJECT_REPOS 会直接报错拒绝）。
    // 仓库仍以本文件 google()/mavenCentral() 为兜底，CI 无 init 脚本时行为一致。
    repositoriesMode.set(RepositoriesMode.PREFER_PROJECT)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "chat7fa4-android"
include(":app")
