# OpenIDEA iOS Crash Log

English · [简体中文](https://github.com/wildcatDownstairs/openidea-ios-crashlog/blob/main/README.zh-CN.md)

**Where to find it:** _Tools › iOS Crash Log: Open Crash Report…_, or open any `.ips` or `.crash` file (File › Open…, the
Project view).

Opens iOS crash reports in [OpenIDEA](https://github.com/l0ng-ai/openidea) in a readable view: `.ips` (iOS 15
and later: a JSON header line followed by a JSON body) and legacy `.crash` text reports.

- The exception type and codes, termination reason and application-specific information at the top
- The crashed thread first and expanded, then the other threads; each frame as image, address, symbol and file:line
- Frames of your app without a symbol are symbolicated with `atos` from the dSYM whose UUID matches the binary
  image. The dSYM is found with Spotlight (`mdfind "com_apple_xcode_dsym_uuids == <UUID>"`), then in
  `~/Library/Developer/Xcode/DerivedData/*/Build/Products/*/` and `~/Library/Developer/Xcode/Archives/*/*.xcarchive/dSYMs/`;
  when none is found, _Choose dSYM…_ picks one (its UUID is checked with `dwarfdump --uuid`)
- System frames stay as reported
- A file:line whose file is in the open project is a link: click it to open the source line in the editor (the
  project file with the same name and the longest matching path wins when the report was built elsewhere)
- _Copy as Text_ copies the report, symbolicated, in the legacy `.crash` layout

`.ips` and `.crash` files open in this view by default; _Open as Text_ in the tab menu shows the raw report.
_Tools › iOS Crash Log: Open Crash Report…_ lists the reports in `~/Library/Logs/DiagnosticReports` (where the crashes of
Simulator apps land), newest first, and opens the chosen one from a copy in the plugin's own folder; _Choose a File in
the Project…_ picks one in the open project.

It is a web page (the custom editor, `[[contributes.customEditors]]` with `web`) plus a small WebAssembly component
that runs the macOS tools, so it needs an OpenIDEA with plugin API 1.16 or later. macOS only (`atos`, `mdfind` and
`dwarfdump` come with Xcode). Capabilities:

| Capability                          | Risk | Why                                                                     |
| ----------------------------------- | ---- | ----------------------------------------------------------------------- |
| `project.read` (required)           | low  | find a frame's source file in the project and open it                   |
| `process:atos` (optional)           | high | symbolicate addresses                                                   |
| `process:mdfind` (optional)         | high | find a dSYM by UUID with Spotlight                                      |
| `process:dwarfdump` (optional)      | high | check a dSYM's UUID                                                     |
| `fs.read:~/Library/Developer/Xcode` | high | list DerivedData and Archives when Spotlight doesn't know the dSYM      |
| `fs.read:~/Library/Logs/DiagnosticReports` | high | list and open the reports there (_Open Crash Report…_)   |
| `clipboard` (optional)              | med. | _Copy as Text_                                                          |

Without the optional ones the report still shows, unsymbolicated. It has no network access.

![A crash report from a test app, symbolicated](https://raw.githubusercontent.com/wildcatDownstairs/openidea-ios-crashlog/main/docs/screenshot.png)

## Install

Search for iOS Crash Log in Settings › Plugins › Available; or download the `.oiplugin` from
[Releases](https://github.com/wildcatDownstairs/openidea-ios-crashlog/releases) and install it with
_Install Plugin from Package File…_.

## Layout

```
plugin.toml          manifest
icon.svg             plugin icon (icon_dark.svg for dark themes)
src/lib.rs           component: dSYM lookup, atos, opening source files (Rust → wasm32-wasip2)
web-src/             page source (TypeScript + Vite)
  main.ts            drawing and messages to the component
  report.ts          parsing .ips / .crash, symbolication requests, text output
  report.test.ts     tests for report
  fixtures/          crash reports of a throwaway app that indexes past the end of an array
web/, dist/          build output, what the package ships (not committed; run yarn build before packing)
docs/                README screenshot (not in the package)
```

## Build

Needs Node 24 (the tests run TypeScript directly), Yarn 4 and Rust with the `wasm32-wasip2` target.

```bash
yarn install
```

```bash
yarn build    # type check, page to web/, component to dist/plugin.wasm
```

```bash
yarn test     # page and component tests
```

`web/` and `dist/` are build output and not committed: run `yarn build` before packing (`openidea-plugin pack`).

## Debugging in the IDE

1. `yarn build`
2. Check and link it with an `openidea-plugin` that supports API 1.16 (shipped with OpenIDEA releases, or
   `cargo run -p ide-host --bin openidea-plugin --` in the OpenIDEA repository):

   ```bash
   openidea-plugin check .
   ```

   ```bash
   openidea-plugin link .
   ```

   `link` writes to the plugin directory of the released IDE by default; to link to the development build
   started by `pnpm dev:app` only, set `OPENIDEA_PLUGINS_DIR=<dev data directory>/plugins`.
3. Allow the capabilities in Settings › Plugins and open an `.ips` file (crashes of apps run in the Simulator are in
   `~/Library/Logs/DiagnosticReports`).
4. After changing the code, `yarn build`, then _Reload_ in Settings › Plugins and reopen the report.

## Release

```bash
yarn build
```

```bash
openidea-plugin pack . --key <publisher private key> --publisher wildcatdownstairs
```

Attach the resulting `wildcatdownstairs.ios-crashlog-<version>.oiplugin` to a GitHub Release, then open a PR to
[openidea-plugins](https://github.com/l0ng-ai/openidea-plugins) that updates `[[versions]]`.

## Implementation notes

- The page parses the report and asks the component to symbolicate the frames without a symbol, one request per
  binary image (UUID, architecture, load address, addresses). The component runs
  `atos -fullPath -arch <arch> -o <dSYM>/Contents/Resources/DWARF/<binary> -l <load address> <addresses…>`.
- Frames other than frame 0 hold return addresses, so they are looked up at address − 1, as Apple's own
  symbolication does; otherwise a frame can point at the line after the call.
- A dSYM found once is remembered by UUID until the component is reclaimed.
- Which images are "your app" is decided by their path: inside an `.app` bundle, or anywhere outside the system
  and Xcode folders. Frameworks embedded in the app count as your app.
- The `.ips` fields are read by name; Apple publishes no schema for them. Reports written by the Simulator on the
  same Mac are often symbolicated by the system already; those frames are kept as they are.
- The test fixtures come from a throwaway app crashed in the Simulator. `crashy.ips` is that report with the
  app's own frames stripped of their symbols, as a report from a device looks; `crashy.crash` is the same report
  in the legacy layout, as _Copy as Text_ writes it. A test also parses a hand-written `.crash` in Apple's own layout.

## Contact

Questions, bugs and suggestions: [GitHub Issues](https://github.com/wildcatDownstairs/openidea-ios-crashlog/issues).

## License

[MIT](LICENSE)
