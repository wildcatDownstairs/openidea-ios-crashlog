# OpenIDEA iOS Crash Log

[English](https://github.com/wildcatDownstairs/openidea-ios-crashlog/blob/main/README.md) · 简体中文

**入口：** _Tools › iOS Crash Log: Open Crash Report…_，或直接打开任意 `.ips`、`.crash` 文件（File › Open…、项目视图）。

在 [OpenIDEA](https://github.com/l0ng-ai/openidea) 里以易读的视图打开 iOS 崩溃报告：`.ips`（iOS 15 及以后：一行 JSON
头，后面是 JSON 正文）和旧版 `.crash` 文本报告。

- 顶部显示异常类型和代码、终止原因、Application Specific Information
- 崩溃的线程排在最前并展开，其后是其他线程；每一帧显示镜像、地址、符号和 文件:行号
- App 自己没有符号的帧，用 UUID 匹配的 dSYM 通过 `atos` 符号化。dSYM 先用 Spotlight 查
  （`mdfind "com_apple_xcode_dsym_uuids == <UUID>"`），再找 `~/Library/Developer/Xcode/DerivedData/*/Build/Products/*/`
  和 `~/Library/Developer/Xcode/Archives/*/*.xcarchive/dSYMs/`；都找不到时用 _Choose dSYM…_ 手动选择（用
  `dwarfdump --uuid` 校验 UUID）
- 系统帧保持报告里的样子
- 文件在当前项目里的 文件:行号 是链接：点击在编辑器里打开那一行（报告是在别的机器上构建的时候，选项目里同名、路径
  结尾相同部分最长的文件）
- _Copy as Text_ 以旧版 `.crash` 的格式复制符号化之后的报告

`.ips` 和 `.crash` 文件默认用这个视图打开；标签页菜单里的 _Open as Text_ 显示原始报告。
_Tools › iOS Crash Log: Open Crash Report…_ 按时间倒序列出 `~/Library/Logs/DiagnosticReports`（模拟器里 App 的崩溃报告也在这里）
里的报告，选中后复制到插件自己的目录再打开；_Choose a File in the Project…_ 选当前项目里的报告。

它由一个网页（自定义编辑器，带 `web` 的 `[[contributes.customEditors]]`）和一个运行 macOS 工具的小 WebAssembly
组件组成，需要插件 API 1.16 及以后的 OpenIDEA。仅 macOS（`atos`、`mdfind`、`dwarfdump` 随 Xcode 安装）。能力：

| 能力                                | 风险 | 用途                                                |
| ----------------------------------- | ---- | --------------------------------------------------- |
| `project.read`（必需）              | 低   | 在项目里找到帧的源文件并打开                        |
| `process:atos`（可选）              | 高   | 符号化地址                                          |
| `process:mdfind`（可选）            | 高   | 用 Spotlight 按 UUID 找 dSYM                        |
| `process:dwarfdump`（可选）         | 高   | 校验 dSYM 的 UUID                                   |
| `fs.read:~/Library/Developer/Xcode` | 高   | Spotlight 找不到 dSYM 时列出 DerivedData 和 Archives |
| `fs.read:~/Library/Logs/DiagnosticReports` | 高 | 列出并打开那里的报告（_Open Crash Report…_） |
| `clipboard`（可选）                 | 中   | _Copy as Text_                                      |

不授予可选能力时报告照样显示，只是不符号化。插件没有网络访问。

![测试 App 的崩溃报告，已符号化](https://raw.githubusercontent.com/wildcatDownstairs/openidea-ios-crashlog/main/docs/screenshot.png)

## 安装

在 Settings › Plugins › Available 里搜索 iOS Crash Log；或从 [Releases](https://github.com/wildcatDownstairs/openidea-ios-crashlog/releases)
下载 `.oiplugin`，用 _Install Plugin from Package File…_ 安装。

## 目录结构

```
plugin.toml          清单
icon.svg             插件图标（深色主题用 icon_dark.svg）
src/lib.rs           组件：查找 dSYM、atos、打开源文件（Rust → wasm32-wasip2）
web-src/             页面源码（TypeScript + Vite）
  main.ts            绘制，以及发给组件的消息
  report.ts          解析 .ips / .crash、符号化请求、文本输出
  report.test.ts     report 的测试
  fixtures/          一个数组越界的临时 App 产生的崩溃报告
web/、dist/          构建产物，即打进包里的内容（不提交；打包前运行 yarn build）
docs/                README 截图（不打进包里）
```

## 构建

需要 Node 24（测试直接运行 TypeScript）、Yarn 4，以及带 `wasm32-wasip2` 目标的 Rust。

```bash
yarn install
```

```bash
yarn build    # 类型检查，页面输出到 web/，组件输出到 dist/plugin.wasm
```

```bash
yarn test     # 页面和组件的测试
```

`web/` 和 `dist/` 是构建产物，不提交：打包（`openidea-plugin pack`）前先运行 `yarn build`。

## 在 IDE 里调试

1. `yarn build`
2. 用支持 API 1.16 的 `openidea-plugin` 检查并链接（随 OpenIDEA 发布，或在 OpenIDEA 仓库里
   `cargo run -p ide-host --bin openidea-plugin --`）：

   ```bash
   openidea-plugin check .
   ```

   ```bash
   openidea-plugin link .
   ```

   `link` 默认写到正式版 IDE 的插件目录；只想链接到 `pnpm dev:app` 启动的开发版，设置
   `OPENIDEA_PLUGINS_DIR=<开发版数据目录>/plugins`。
3. 在 Settings › Plugins 里允许所需能力，打开一个 `.ips` 文件（在模拟器里运行的 App 的崩溃报告在
   `~/Library/Logs/DiagnosticReports`）。
4. 改代码后 `yarn build`，在 Settings › Plugins 里 _Reload_，再重新打开报告。

## 发布

```bash
yarn build
```

```bash
openidea-plugin pack . --key <发布者私钥> --publisher wildcatdownstairs
```

把生成的 `wildcatdownstairs.ios-crashlog-<版本>.oiplugin` 附到 GitHub Release，再向
[openidea-plugins](https://github.com/l0ng-ai/openidea-plugins) 提 PR 更新 `[[versions]]`。

## 实现说明

- 页面解析报告，把没有符号的帧交给组件符号化，每个二进制镜像一个请求（UUID、架构、加载地址、地址列表）。组件运行
  `atos -fullPath -arch <架构> -o <dSYM>/Contents/Resources/DWARF/<二进制> -l <加载地址> <地址…>`。
- 第 0 帧以外的地址是返回地址，按「地址 − 1」查，和 Apple 自己的符号化一致；不减的话可能指到调用的下一行。
- 找到过的 dSYM 按 UUID 记住，直到组件被回收。
- 哪些镜像算「App 自己的」按路径判断：在 `.app` 包里，或不在系统和 Xcode 的目录下。App 内嵌的框架也算。
- `.ips` 的字段按名字读取；Apple 没有公开它的 schema。同一台 Mac 上模拟器写的报告往往已经被系统符号化，这些帧保持原样。
- 测试数据来自一个在模拟器里崩溃的临时 App。`crashy.ips` 是那份报告去掉 App 自身帧的符号之后的样子（和真机报告一样）；
  `crashy.crash` 是同一份报告的旧版格式，即 _Copy as Text_ 写出的内容。另有一个测试解析按 Apple 原格式手写的 `.crash`。

## 联系

问题、Bug 和建议：[GitHub Issues](https://github.com/wildcatDownstairs/openidea-ios-crashlog/issues)。

## 许可证

[MIT](LICENSE)
