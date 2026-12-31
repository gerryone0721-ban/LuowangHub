# 洛望Hub（LuowangHub）

基于 [HGhub](https://github.com/Minireel/HGhub) 改造的桌面 / Android 视频应用，使用 Tauri 2 + React + TypeScript + Rust 构建。本仓库为个人学习与研究用途的开源快照，包含全部制作源码。

> **版权与许可**：本项目基于 HGhub（[PolyForm Noncommercial License 1.0.0](LICENSE)）修改，版权归 HGhub contributors 所有，修改部分同样遵循该许可，**仅限非商业用途**。再分发时请保留 `LICENSE` 与署名。详见文末「署名与声明」。

## 相对上游的主要改动

### 1. 红剧（红果短剧）
- 移除原「阅读」栏目，新增「红剧」栏目（`src/hongju/`、`hongju/`、`src-tauri/android/HongjuPlugin.kt`）。
- 内容能力：首页推荐、分类发现、搜索、作品详情与选集、相关剧集（同系列 / 同 IP）、红果账号扫码登录。
- **随心看**：全屏竖滑视频流，对齐短剧吖 App 的官方推荐流规则（`RecommendationFeed` + 游标持久化续刷 + 已看去重）；进入后自动预取后两部；右上角提供搜索入口。
- **播放器**：左右点按快进/快退 10 秒、上下滑切集、进度条拖动、按视频宽高自动横竖屏；接入红果时间轴弹幕（「弹」开关 + 弹幕设置：字号 / 不透明度 / 速度 / 显示区域）。
- **本机收藏**：收藏保存在本机 `hongju_favorites.json`，无需登录；已登录时同步红果云端收藏。
- 桌面端与 Android 端共用 `hongju/` 下的纯 Kotlin 服务层与 `com.duanjuya.core` 业务代码。

### 2. 短视频
- 竖屏短视频流（`src/plugins/ShortFeedPage.tsx`、`src-tauri/android/shortfeed/`）：原生 ExoPlayer 覆盖层播放，底部菜单栏保持可见。
- 后台链接管理：支持自定义短视频源、请求头与字段映射。
- 源站 Cloudflare 人机验证处理：先以隐藏 WebView 自动通过托管挑战；若需人工点选/滑块，则弹出**可见验证窗口**，用户点一次通过后自动继续并复用 Cookie。

### 3. 其他
- 下载管理（`src/components/DownloadDock.tsx`、`src-tauri/src/downloads.rs`、`mp4remux.rs`）。
- 内容范围设置：选择「标准」时隐藏短视频栏目，选「完整」才显示。
- 作品详情页重排为纵向分区（标题 / 封面 / 简介 / 选集 / 剧照）。

## 目录结构

```text
src/                      React 前端（含 src/hongju 红剧页面、src/plugins 插件与短视频）
hongju/                   红剧 Kotlin 服务层 + com.duanjuya.core（桌面 JVM / Android 共用）
src-tauri/                Tauri Rust 端与原生源码
  src/                    Rust 命令（hongju、downloads、mp4remux、shortfeed 等）
  crates/hpp/             插件运行时
  android/                Android 原生 Kotlin（插件、短视频覆盖层、验证弹窗等）
scripts/                  开发、同步与测试脚本
docs/                     上游文档
```

## 构建说明

### 环境
- Node.js 22、pnpm 10、Rust 1.90+
- Android：JDK 17、Android SDK、NDK（build.gradle.kts 中 compileSdk 36）、libclang

### 前端
```bash
pnpm install
pnpm build
```

### 红剧服务（桌面端 fatJar）
```bash
cd hongju
gradle fatJar          # 仓库未附带 gradle-wrapper.jar，若缺少可先执行 gradle wrapper
# 产物：hongju/build/libs/hongju-server.jar
```

### Android APK
```bash
# 1. 生成图标资源（仓库未提交二进制图标文件，使用 svg 重新生成）
pnpm tauri icon app-icon.svg

# 2. 初始化原生工程（首次）
pnpm tauri android init --ci

# 3. 同步原生源码 / 图标 / 网络与短视频配置 / 红剧源码配置
node scripts/sync-android-icons.mjs
node scripts/sync-android-network.mjs

# 4. 编译 Rust 动态库并打包（详见 scripts/build-android.sh）
bash scripts/build-android.sh
```

`src-tauri/gen/`、`src-tauri/target/`、`node_modules/`、`hongju/build/` 等构建产物未纳入仓库。

## 署名与声明
- 原项目：[HGhub](https://github.com/Minireel/HGhub)，Copyright (c) 2026 HGhub contributors，许可证 [PolyForm Noncommercial 1.0.0](LICENSE)。
- 本项目不内置任何内容源，不提供官方源列表；所有内容、接口与账号归对应平台所有。
- 红剧 / 短视频等模块仅对公开接口做客户端适配，仅供个人学习、研究与技术交流，请勿用于任何商业用途；请于下载后 24 小时内删除相关内容。
- 若权利人认为内容不当，请联系仓库所有者删除。
