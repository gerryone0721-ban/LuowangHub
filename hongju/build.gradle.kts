plugins {
    kotlin("jvm") version "2.1.20"
    application
}

kotlin { jvmToolchain(17) }

// 桌面端 HTTP 入口（依赖 com.sun.net.httpserver）单独放 driver 目录，Android 工程不引用它
sourceSets {
    main {
        kotlin.srcDir("src/main/driver/kotlin")
    }
}

dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.json:json:20240303")
    implementation("org.jsoup:jsoup:1.23.2")
}

application { mainClass.set("com.luowang.hongju.ServerMainKt") }

/** 自包含 jar：core + 服务层 + 依赖，Windows 端用 jlink 的 java 运行。 */
tasks.register<Jar>("fatJar") {
    archiveBaseName.set("hongju-server")
    archiveVersion.set("")
    duplicatesStrategy = DuplicatesStrategy.EXCLUDE
    manifest { attributes["Main-Class"] = "com.luowang.hongju.ServerMainKt" }
    from(sourceSets.main.get().output)
    val runtimeClasspath = configurations.runtimeClasspath.get()
    from({ runtimeClasspath.filter { it.name.endsWith("jar") }.map { zipTree(it) } })
    exclude { it.path.startsWith("META-INF/") &&
        (it.path.substringAfterLast('.').uppercase() in setOf("SF", "DSA", "RSA", "EC")) }
    dependsOn(tasks.named("classes"))
}
