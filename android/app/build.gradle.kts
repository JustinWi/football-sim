plugins { id("com.android.application") }

val webRoot = rootProject.projectDir.parentFile
val webAssets = tasks.register<Sync>("bundleWebAssets") {
    from(webRoot) { include("index.html", "app.js", "vision.js", "style.css") }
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
android {
    namespace = "com.fieldline.camera"
    compileSdk = 37
    defaultConfig {
        applicationId = "com.fieldline.camera"
        minSdk = 29
        targetSdk = 37
        versionCode = 1
        versionName = "1.0"
    }
    sourceSets["main"].assets.srcDir(layout.buildDirectory.dir("generated/webAssets").get().asFile)
    sourceSets["test"].resources.srcDir(layout.buildDirectory.dir("generated/testVectors").get().asFile)
}
tasks.named("preBuild") { dependsOn(webAssets) }
tasks.matching { it.name.startsWith("merge") && it.name.endsWith("Assets") }.configureEach { dependsOn(webAssets) }
tasks.matching { it.name.endsWith("UnitTestJavaRes") }.configureEach { dependsOn(parityVectors) }
dependencies {
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
}
