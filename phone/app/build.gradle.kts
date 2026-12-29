import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.compose.compiler)
}

val firebase = Properties()
val settingsFile = rootProject.file(providers.environmentVariable("FIREBASE_PROPERTIES").orElse("firebase.properties").get())
if (settingsFile.isFile) {
    settingsFile.inputStream().use { firebase.load(it) }
}

android {
    namespace = "com.clupai.monocode"
    compileSdk = 37
    sourceSets["main"].assets.directories.add("../games/page")

    defaultConfig {
        // Installs beside the old Expo app (com.monocode.mobile).
        applicationId = "com.clupai.monocode"
        minSdk = 28
        targetSdk = 37
        versionCode = 1
        versionName = "0.1"
        for (name in listOf("appId", "apiKey", "projectId", "senderId")) {
            val value = firebase.getProperty(name, "").trim()
            require(value.matches(Regex("[A-Za-z0-9_.:-]*"))) { "Invalid Firebase setting for $name" }
            buildConfigField("String", "firebase" + name.replaceFirstChar { it.uppercase() }, "\"$value\"")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // Debug key until the phone app has its own release key.
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    constraints {
        implementation("androidx.fragment:fragment:1.9.2") {
            because("The permission launcher needs Fragment 1.3 or newer")
        }
    }
    implementation(project(":core"))
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.material3)
    implementation(libs.compose.ui.tooling.preview)
    implementation(libs.activity.compose)
    implementation(libs.code.scanner)
    implementation(libs.firebase.messaging)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.webkit)
    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
}
