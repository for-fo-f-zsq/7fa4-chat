// Android 壳应用模块（A1 方案；docs/android-design.md §4/§6/§8）。
// 纯 Kotlin + WebView，不含 Tauri；Rust 逻辑来自 crates/7fa4-android-jni 的
// libchat7fa4_core.so（由 android/scripts/build.mjs 拷入 src/main/jniLibs/arm64-v8a/）。
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// versionName/versionCode 由构建脚本从仓库根 package.json 注入；
// 直接 gradlew 时回退到 5.0.0 / 50000，保证可独立构建。
val appVersionName: String = (findProperty("versionName") as String?) ?: "5.0.0"
val appVersionCode: Int = ((findProperty("versionCode") as String?) ?: "50000").toInt()

android {
    namespace = "com.forfof.chat7fa4"
    compileSdk = 35
    ndkVersion = "27.2.12479018"

    defaultConfig {
        applicationId = "com.forfof.chat7fa4"
        minSdk = 24
        targetSdk = 35
        versionCode = appVersionCode
        versionName = appVersionName
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        // 只发 arm64（真机为 arm64-v8a；docs/android-design.md §8）。
        ndk {
            abiFilters += listOf("arm64-v8a")
        }
        // 自更新清单地址：默认与桌面端同源自托管 feed（GitLab 886 generic latest.json），
        // 构建脚本/CI 可用 -PupdateManifestUrl=... 覆盖。
        buildConfigField(
            "String",
            "UPDATE_MANIFEST_URL",
            "\"${(findProperty("updateManifestUrl") as String?) ?: "https://jx.7fa4.cn:9080/api/v4/projects/886/packages/generic/7FA4-Chat/latest/latest.json"}\"",
        )
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
            applicationIdSuffix = ".debug"
        }
        release {
            isMinifyEnabled = false // JNI/反射面大，先不开混淆；如需 R8 见 README
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // 签名：keystore 不入库，用环境变量或 local keystore 属性；未配置时用 debug 签名以便真机验证。
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        buildConfig = true
        viewBinding = false
    }

    packaging {
        // 保留 .so 原始路径，JNI System.loadLibrary("chat7fa4_core") 可直接加载。
        jniLibs {
            useLegacyPackaging = false
        }
        resources {
            excludes += listOf("META-INF/*.kotlin_module", "DebugProbesKt.bin")
        }
    }

    // 前端构建产物由 android/scripts/build.mjs 解压/拷贝到 assets/dist，这里手工把
    // 源码目录下 assets/dist 挂进 assets（默认就在 src/main/assets 下，无需额外配置）。
    sourceSets {
        getByName("main") {
            jniLibs.srcDirs("src/main/jniLibs")
        }
    }

    testOptions {
        unitTests {
            isReturnDefaultValues = true
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")

    testImplementation("junit:junit:4.13.2")
    // org.json 在 android.jar 里是 stub，JVM 单测需要真实实现。
    testImplementation("org.json:json:20240303")

    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test:core-ktx:1.6.1")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.6.1")
}
