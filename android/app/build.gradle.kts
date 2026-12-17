plugins { id("com.android.application") }

val webRoot = rootProject.projectDir.parentFile
val webAssets = tasks.register<Sync>("bundleWebAssets") {
    from(webRoot) { include("index.html", "app.js", "projection.js", "vision.js", "style.css") }
    into(layout.buildDirectory.dir("generated/webAssets"))
}
val parityVectors = tasks.register<Exec>("exportVisionVectors") {
    val output = layout.buildDirectory.file("generated/testVectors/vision.json")
    workingDir(webRoot)
    inputs.files(webRoot.resolve("vision.js"), webRoot.resolve("test/native-vectors.mjs"))
    outputs.dir(layout.buildDirectory.dir("generated/testVectors"))
    doFirst { output.get().asFile.parentFile.mkdirs() }
    commandLine("node", "test/native-vectors.mjs", output.get().asFile.absolutePath)
}
val castAppId = providers.gradleProperty("fieldlineCastAppId").orElse("").get().trim()
require(castAppId.isEmpty() || Regex("[0-9A-F]{8}").matches(castAppId)) { "fieldlineCastAppId must be empty or 8 upper-case hex digits" }
android {
    buildFeatures { buildConfig = true }
    namespace = "com.fieldline.camera"
    compileSdk = 37
    val stableKeystore = System.getenv("FIELDLINE_KEYSTORE")
    if (!stableKeystore.isNullOrBlank()) {
        signingConfigs.getByName("debug") {
            storeFile = file(stableKeystore)
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
    }
    defaultConfig {
        applicationId = "com.fieldline.camera"
        minSdk = 29
        targetSdk = 37
        versionCode = 11
        versionName = "1.9.0"
        buildConfigField("String", "CAST_APP_ID", "\"$castAppId\"")
    }
    sourceSets["main"].assets.srcDir(layout.buildDirectory.dir("generated/webAssets").get().asFile)
    sourceSets["test"].resources.srcDir(layout.buildDirectory.dir("generated/testVectors").get().asFile)
}
tasks.named("preBuild") { dependsOn(webAssets) }
tasks.matching { it.name.startsWith("merge") && it.name.endsWith("Assets") }.configureEach { dependsOn(webAssets) }
tasks.matching { it.name.endsWith("UnitTestJavaRes") }.configureEach { dependsOn(parityVectors) }
dependencies {
    implementation("com.google.android.gms:play-services-cast-framework:22.3.1")
    implementation("androidx.mediarouter:mediarouter:1.9.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
}
