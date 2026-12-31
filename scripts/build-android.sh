#!/usr/bin/env bash
# 编译 arm64 Debug APK 的参考脚本（按本机环境调整路径）。
# 依赖：JDK 17、Android SDK/NDK、Rust aarch64-linux-android 目标、pnpm、libclang。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
: "${ANDROID_HOME:?请设置 ANDROID_HOME}"
: "${NDK_HOME:?请设置 NDK_HOME}"
: "${JAVA_HOME:?请设置 JAVA_HOME}"
: "${CARGO_TARGET_DIR:?请设置 CARGO_TARGET_DIR（避免污染源码目录）}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"

cd "$ROOT"

# 1. 同步前端资源与 Android Kotlin/图标/网络配置
pnpm build
node scripts/sync-android-icons.mjs
node scripts/sync-android-network.mjs

# 2. 交叉编译 Rust 原生库
cargo build --package huangguo-client --manifest-path src-tauri/Cargo.toml --target aarch64-linux-android --lib

# 3. 裁剪并放入 JNI 目录
JNI="$ROOT/src-tauri/gen/android/app/src/main/jniLibs/arm64-v8a"
mkdir -p "$JNI"
"$NDK_HOME/toolchains/llvm/prebuilt/windows-x86_64/bin/llvm-strip.exe" \
  "$CARGO_TARGET_DIR/aarch64-linux-android/debug/libhuangguo_client_lib.so" \
  -o "$JNI/libhuangguo_client_lib.so" 2>/dev/null || \
  cp "$CARGO_TARGET_DIR/aarch64-linux-android/debug/libhuangguo_client_lib.so" "$JNI/libhuangguo_client_lib.so"

# 4. Gradle 打包（跳过 Tauri 的 rustBuild 任务）
cd "$ROOT/src-tauri/gen/android"
./gradlew assembleArm64Debug -PabiList=arm64-v8a -PtargetList=aarch64 \
  -x :app:rustBuildArm64Debug --no-daemon

echo "DONE: $ROOT/src-tauri/gen/android/app/build/outputs/apk/arm64/debug/app-arm64-debug.apk"
