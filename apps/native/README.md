# Neo Ledger 原生统一客户端

这里是 Windows、macOS、Android、iOS/iPadOS、平板和 Web/PWA 共用的 Flutter 客户端工程。它与 `android-companion/` 不同：伴侣应用只负责 Android 通知/无障碍采集，本工程负责完整的登录、账本、资产、流水和记账界面。原生客户端不是一个只展示网页的壳，所有业务操作都通过统一 API 和本地离线队列完成。

## 本地运行

```bash
flutter pub get
flutter analyze
flutter test
flutter run -d chrome
flutter run -d windows
flutter run -d macos
flutter run -d android
```

Android、Web、Windows 和 macOS 当前已在 GitHub Actions 完成构建流程验证；本地 Android 包必须显式启用 debug 签名参数，因此仅是测试包。iOS 需要完整 Xcode 与 Apple 签名；Windows 构建需要 Windows runner，macOS 构建需要 macOS runner。跨平台产物由 `.github/workflows/native-release.yml` 在 GitHub Actions 上构建。

Windows 当前稳定 Release `native-v1.2.16` 已同时提供便携 ZIP 和 Inno Setup 安装器，完整桌面客户端可直接安装或解压使用。该 Release 的 EXE 未配置代码签名，Windows 可能显示 SmartScreen 警告；生产分发版本仍应配置代码签名。GitHub Actions 仍会在 `neo-ledger-windows` artifact 中提供同类构建产物。

macOS 的 `main` 分支会生成 `macos-preview-v1.2.16` 预览 Release，包含 DMG 和便携 `.app` ZIP；测试包未配置 Developer ID 签名/公证，首次安装需在 Finder 中右键应用并选择“打开”。下一次 `native-v*` 稳定发布会同时包含 macOS DMG/ZIP；生产包应完成签名、公证和 Gatekeeper 验收。

## 发布与更新

原生客户端使用独立标签：

```bash
VERSION=X.Y.Z
git tag "native-v${VERSION}"
git push origin "native-v${VERSION}"
```

工作流会构建 Android APK/AAB、Windows 安装器和便携 ZIP、macOS DMG 和便携 `.app` ZIP、iOS 未签名归档和 Web 归档，并上传到 GitHub Release。客户端内的“检查更新”只读取 `native-v*` Release，不会把 Web、macOS 预览或 Android 伴侣版本误认为稳定原生客户端版本。也就是说，普通 main 分支的 CI artifact 和 `macos-preview-v*` 预览 Release 不会被稳定版“检查更新”主动选择；`native-v*` Release 上传后，安装包才会进入应用内更新通道。Windows 更新前会校验 SHA-256 清单；Windows/macOS 签名状态以 `RELEASE_STATUS.json` 为准。macOS 更新入口会优先打开 DMG 下载，由用户完成 Finder 安装；iOS 真机分发由 `.github/workflows/ios-testflight.yml` 单独负责。

## 当前迁移范围

已落地：登录、账本和账户增删改、首页收入/支出/结余、账户资产、流水列表、记一笔、预算、固定订阅、分期、存钱目标、数字资产、响应式移动/平板/桌面导航、按服务器与账号隔离的离线队列、数据中心备份/恢复预检、分类管理、偏好设置、AI 请求入口、JSON/CSV 账单文件导入、分账结算、统计/预测、FIRE 参数和 GitHub 原生版本检查。所有设备通过当前登录服务的 API 读写账本；NAS 与 OCI 是独立服务。原生端导入支持文件选择或粘贴；Web 端仍支持 Excel、PDF、图片等更丰富的文件识别流程。

仍需平台级交付或真实设备验收的能力：Android 通知/无障碍采集已并入主 APK，但仍需真实设备回归；iOS 原生快捷指令 URL 入口已接入，仍需真机回归，另外还包括分享入口、Passkey/本地生物识别锁、银行/OCR 导入的真实设备体验，以及 Apple/Windows 正式签名分发。当前这些边界会在界面和发布文档中明确标注，不把服务端 API 或未签名归档伪装成已完成的平台能力。

## 版本更新规则

原生客户端只识别正式 GitHub Release 中的 `native-v*` 标签。例如 `native-v1.2.16` 会被 Android、Windows、macOS、iOS/iPadOS 和桌面端的检查更新识别；普通 `v*` 是 Web 发布，`android-v*` 是 Android 伴侣发布，`macos-preview-v*` 是 macOS 测试预览。Android 稳定标签构建必须使用正式发布签名；Windows/macOS 标签构建会强制记录签名状态，未签名包只能用于测试。当前 Windows v1.2.16 已发布但未签名，macOS 预览包未签名/未公证。iOS 真机安装必须通过 Apple 签名和 TestFlight/App Store，不能用模拟器归档代替。
