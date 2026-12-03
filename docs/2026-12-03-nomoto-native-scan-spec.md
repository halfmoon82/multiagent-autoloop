# Spec：NoMoTo 原生扫码（相机 + 相册）

状态：已确认（2026-12-03）。PRD：docs/2026-12-03-nomoto-native-scan-prd.md。计划：docs/dag-plans/nomoto-native-scan-20261203.json。

## 技术选型
- JourneyApps zxing-android-embedded 4.3.0（Apache-2.0）提供 CaptureActivity/ScanContract 与相机生命周期；ZXing core 做相册静态图解码。版本固定，来源与许可写入 `mobile/app/native/THIRD_PARTY.md`。
- 上游支持 SDK21+ 但要求 coreLibraryDesugaring；应用 minSdk 保持 23，不静默提升。
- 薄 Capacitor 插件 `AutoloopQrScan`（`startCamera` / `pickImage`），在 MainActivity.super.onCreate 之前注册；JS 侧经 `window.AutoloopQrScan` 垫片调用。

## 相册
系统图片选择器（ACTION_OPEN_DOCUMENT/GET_CONTENT）+ 临时 URI 授权，不申请存储权限。解码在后台线程；先读尺寸再按 inSampleSize 降采样（长边上限固定），按 EXIF 旋转；流与 Bitmap 释放。用 ZXing 多码解码；多个二维码都可绑定时报「有多个二维码」而不选任意一个。不持久化、不上传、不记录 URI 与内容。

## JS 侧
- 原生壳（存在 `window.Capacitor` 的 APK）必须走原生桥；桥缺失或报错只显示可见错误，不回退 getUserMedia。浏览器环境保留 jsQR 相机，相册用现有 jsQR 解码。
- 相机、相册、手工提交共用同一个「忙」守卫：绑定在途或另一个扫码在途时拒绝新的开始；过期回调（世代号）丢弃。
- 载荷一律经 `shell.mjs` 的 `parseBindPayload` 严格校验后调用现有 `doBind`；失败沿用既有状态行。
- 新增浏览器模块同时登记到本地资源与 `src/server.mjs` 白名单。

## 构建
`build-apk.mjs` 的 gradle 合并除 `implementation` 外同步 `coreLibraryDesugaring` 与 `compileOptions`（desugar_jdk_libs）；CI 的 native-compile 与脚本使用同一合并口径，并跑 Java 合成图解码单测。

## 错误与边界
权限拒绝、取消、无码、读图失败、非法载荷、多码、桥缺失均有固定中文提示。取消不提交绑定。

## 未覆盖
真机相机、HarmonyOS 4.2 兼容、系统选择器行为、原签名 APK 装机。均由 #546 的另一台机器打包后人工验收。

## 验收命令
`npm test`、`npm run test:browser`、native Java 编译与单测（CI native-compile）。
