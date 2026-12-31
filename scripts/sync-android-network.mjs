import { existsSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Persist the release fix outside gen/: safe to rerun after every android init.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const main = join(root, "src-tauri/gen/android/app/src/main");
const manifest = join(main, "AndroidManifest.xml");
if (existsSync(manifest)) {
  const java = join(main, "java/com/hghub/player");
  mkdirSync(java, { recursive: true });
  copyFileSync(join(root, "src-tauri/android/MainActivity.kt"), join(java, "MainActivity.kt"));
  copyFileSync(join(root, "src-tauri/android/OrientationPlugin.kt"), join(java, "OrientationPlugin.kt"));
  copyFileSync(join(root, "src-tauri/android/LoginWebViewProfile.kt"), join(java, "LoginWebViewProfile.kt"));
  for (const name of ["LoginWebViewPlugin.kt", "LoginWebViewActivity.kt", "PluginDocumentsPlugin.kt", "PluginDocumentPaths.kt", "ShortFeedPlugin.kt", "HongjuPlugin.kt"]) {
    copyFileSync(join(root, "src-tauri/android", name), join(java, name));
  }
  const test = join(main, "../androidTest");
  const testJava = join(test, "java/com/hghub/player");
  mkdirSync(testJava, { recursive: true });
  copyFileSync(join(root, "src-tauri/android/tests/LoginProfileIsolationTest.kt"), join(testJava, "LoginProfileIsolationTest.kt"));
  copyFileSync(join(root, "src-tauri/android/tests/AndroidManifest.xml"), join(test, "AndroidManifest.xml"));
  copyFileSync(join(root, "src-tauri/android/tests/ProcessLoginIsolationTest.kt"), join(testJava, "ProcessLoginIsolationTest.kt"));
  const unit = join(main, "../test/java/com/hghub/player");
  mkdirSync(unit, { recursive: true });
  copyFileSync(join(root, "src-tauri/android/tests/PluginDocumentPathsTest.kt"), join(unit, "PluginDocumentPathsTest.kt"));
  const debug = join(main, "../debug");
  const debugJava = join(debug, "java/com/hghub/player");
  mkdirSync(debugJava, { recursive: true });
  copyFileSync(join(root, "src-tauri/android/tests/process/ProcessIsolationFixture.kt"), join(debugJava, "ProcessIsolationFixture.kt"));
  copyFileSync(join(root, "src-tauri/android/tests/process/AndroidManifest.xml"), join(debug, "AndroidManifest.xml"));
  mkdirSync(join(main, "res/xml"), { recursive: true });
  copyFileSync(join(root, "src-tauri/android/network_security_config.xml"), join(main, "res/xml/network_security_config.xml"));
  let xml = readFileSync(manifest, "utf8");
  if (/android:networkSecurityConfig=/.test(xml)) xml = xml.replace(/android:networkSecurityConfig="[^"]*"/, 'android:networkSecurityConfig="@xml/network_security_config"');
  else xml = xml.replace(/<application\b/, '<application android:networkSecurityConfig="@xml/network_security_config"');
  if (!xml.includes('android:name=".LoginWebViewActivity"')) {
    xml = xml.replace("</application>", '    <activity android:name=".LoginWebViewActivity" android:exported="false" android:process=":hpp_login" android:configChanges="orientation|keyboardHidden|keyboard|screenSize|screenLayout|smallestScreenSize|uiMode" android:theme="@android:style/Theme.Material.Light.NoActionBar" />\n    </application>');
  }
  writeFileSync(manifest, xml);
  console.log("[android] 已同步应用内媒体回环网络配置");

  // ---- 竖屏短视频刷流模块（按《短视频模块_交接规格》移植） ----
  const shortfeedSrc = join(root, "src-tauri/android/shortfeed");
  const shortfeedDst = join(java, "shortfeed");
  if (existsSync(shortfeedSrc)) {
    mkdirSync(shortfeedDst, { recursive: true });
    for (const f of ["ShortFeedConfigStore.kt", "ShortFeedProxyClient.kt", "ShortFeedWebFetcher.kt", "ShortFeedFavoritesStore.kt"]) {
      copyFileSync(join(shortfeedSrc, f), join(shortfeedDst, f));
    }
  }
  const webDst = join(main, "assets/web");
  if (existsSync(webDst)) {
    copyFileSync(join(root, "src-tauri/android/shortfeed-web/links.json"), join(webDst, "links.json"));
  }

  let m = readFileSync(manifest, "utf8");
  if (!m.includes("android.permission.ACCESS_NETWORK_STATE")) {
    m = m.replace(/<uses-permission android:name="android\.permission\.INTERNET"\s*\/>/,
      '<uses-permission android:name="android.permission.INTERNET" />\n    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />');
  }
  if (!m.includes("android.permission.WRITE_EXTERNAL_STORAGE")) {
    m = m.replace(/<uses-permission android:name="android\.permission\.ACCESS_NETWORK_STATE"\s*\/>/,
      '<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />\n    <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="28" />');
  }
  writeFileSync(manifest, m);

  const gradle = join(main, "../build.gradle.kts");
  if (existsSync(gradle)) {
    let g = readFileSync(gradle, "utf8");
    if (!g.includes("media3-exoplayer")) {
      g = g.replace(/kotlinOptions\s*\{\s*jvmTarget\s*=\s*"1\.8"\s*\}/,
        'compileOptions {\n        sourceCompatibility = JavaVersion.VERSION_17\n        targetCompatibility = JavaVersion.VERSION_17\n    }\n    kotlinOptions {\n        jvmTarget = "17"\n    }');
      g = g.replace(/implementation\("com\.google\.android\.material:material:[^"]+"\)/,
        (line) => line + '\n    implementation("androidx.media3:media3-exoplayer:1.2.0")\n' +
          '    implementation("androidx.media3:media3-exoplayer-hls:1.2.0")\n' +
          '    implementation("androidx.media3:media3-ui:1.2.0")\n' +
          '    implementation("com.squareup.okhttp3:okhttp:4.12.0")');
      writeFileSync(gradle, g);
    }
  }
  console.log("[android] 已同步竖屏刷流模块与后台链接管理");

  // ---- 红剧（红果短剧）模块：hongju 源码加入 Android 编译，并补 jsoup 依赖 ----
  if (existsSync(gradle)) {
    let g2 = readFileSync(gradle, "utf8");
    if (!g2.includes("hongju/src/main/kotlin")) {
      g2 = g2.replace(/\napply\(from = "tauri\.build\.gradle\.kts"\)/,
        '\n// 红剧服务层与桌面端共用同一份 Kotlin 源码\nandroid {\n    sourceSets {\n        getByName("main") {\n            java.srcDir("../../../../hongju/src/main/kotlin")\n        }\n    }\n}\n\napply(from = "tauri.build.gradle.kts")');
      writeFileSync(gradle, g2);
      console.log("[android] 已同步红剧 Kotlin 源码目录");
    }
    if (!g2.includes("org.jsoup:jsoup")) {
      g2 = readFileSync(gradle, "utf8");
      g2 = g2.replace(/(implementation\("com\.squareup\.okhttp3:okhttp:[^"]+"\))/,
        '$1\n    implementation("org.jsoup:jsoup:1.23.2")');
      writeFileSync(gradle, g2);
      console.log("[android] 已同步红剧依赖 jsoup");
    }
  }
}
