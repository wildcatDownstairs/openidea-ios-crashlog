//! iOS Crash Log for OpenIDEA. The page (web/index.html) parses `.ips` and
//! `.crash` reports and draws them; this code does what the page can't:
//! finds the dSYM of a binary image by its UUID (Spotlight, then DerivedData
//! and Archives, or one the user chooses), symbolicates addresses with `atos`,
//! and opens a frame's source file when it is in the project.

use std::collections::HashMap;

use openidea_plugin::host::{self, fs};
use openidea_plugin::views::{View, ViewEvent, Viewport, Views};
use openidea_plugin::{Error, FileDialog, FileFilter, FileKind, Invocation, PickItem, Plugin, register_plugin};
use serde_json::{Map, Value, json};

pub const VIEW: &str = "report";
const XCODE: &str = "~/Library/Developer/Xcode";
/// Where macOS saves crash reports, the iOS Simulator's included.
const REPORTS: &str = "~/Library/Logs/DiagnosticReports";
const OTHER: &str = "\u{0}other";

#[derive(Default)]
pub struct CrashLog {
    /// UUID → DWARF binary inside a dSYM, found or chosen earlier.
    dwarf: HashMap<String, String>,
}

impl Plugin for CrashLog {
    fn run_command(&mut self, id: &str, _ctx: &Invocation, _arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "open" => open_report().map(|_| None),
            _ => Err(Error::NotFound(id.into())),
        }
    }
}

fn is_report(name: &str) -> bool {
    name.ends_with(".ips") || name.ends_with(".crash")
}

/// Report names, newest first: (name, modified seconds).
pub fn newest_first(mut reports: Vec<(String, u64)>) -> Vec<String> {
    reports.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    reports.into_iter().map(|(name, _)| name).collect()
}

/// Tools › Open Crash Report…: the reports in DiagnosticReports, newest first, or a file
/// chosen in the project. The custom editor can only open project files and the plugin's
/// own files, so a report from DiagnosticReports is copied into the plugin's directory.
fn open_report() -> Result<(), Error> {
    let listed = fs::read_dir(REPORTS);
    let mut items = Vec::new();
    if let Ok(entries) = &listed {
        let _task = host::begin_task("Listing crash reports", false);
        let reports = entries
            .iter()
            .filter(|e| e.kind == FileKind::File && is_report(&e.name))
            .map(|e| {
                let modified = fs::stat(&format!("{REPORTS}/{}", e.name)).ok().and_then(|s| s.modified).unwrap_or(0);
                (e.name.clone(), modified)
            })
            .collect();
        // ponytail: at most 200 listed; older ones through File › Open…
        items.extend(newest_first(reports).into_iter().take(200).map(|n| PickItem::new(&n, &n)));
    }
    let other = match &listed {
        Ok(_) if items.is_empty() => format!("No reports in {REPORTS}"),
        Ok(_) => "A report in the project".to_owned(),
        Err(Error::Denied(_)) => format!("Allow fs.read:{REPORTS} in Settings › Plugins to list its reports here"),
        Err(e) => e.to_string(),
    };
    items.push(PickItem::new(OTHER, "Choose a File in the Project…").description(&other));
    let Some(key) = host::pick("Open Crash Report", &items)? else { return Ok(()) };
    if key != OTHER {
        // ponytail: copies stay until uninstall; reports are a few hundred KB
        let copy = format!("{}/{key}", fs::plugin_dir()?);
        fs::write_bytes(&copy, &fs::read_bytes(&format!("{REPORTS}/{key}"))?)?;
        return host::open_location(&copy, 0, 0);
    }
    let dialog = FileDialog {
        save: false,
        name: None,
        filters: vec![FileFilter { name: "Crash Report".into(), extensions: vec!["ips".into(), "crash".into()] }],
    };
    let Some(path) = host::pick_file("Open Crash Report", &dialog)? else { return Ok(()) };
    if host::project_of(&path).is_none() {
        return Err(Error::Invalid(format!("{path} isn't in an open project: open it with File › Open…")));
    }
    host::open_location(&path, 0, 0)
}

/// `dwarfdump --uuid` lines: `UUID: D1C9…BBC4 (arm64) /x/Crashy.app.dSYM/Contents/Resources/DWARF/Crashy`
/// as (uuid, arch, path).
pub fn parse_dwarfdump(text: &str) -> Vec<(String, String, String)> {
    text.lines()
        .filter_map(|l| {
            let rest = l.strip_prefix("UUID: ")?;
            let (uuid, rest) = rest.split_once(" (")?;
            let (arch, path) = rest.split_once(") ")?;
            Some((uuid.to_uppercase(), arch.to_owned(), path.to_owned()))
        })
        .collect()
}

/// One `atos -fullPath` line: `Order.price(at:) (in Crashy) (/src/Order.swift:20)`,
/// `foo (in Crashy) + 12`; an address it couldn't resolve (`0x… (in Crashy)`) is `None`.
pub fn parse_atos_line(line: &str) -> Option<Value> {
    let (symbol, rest) = line.split_once(" (in ")?;
    if symbol.starts_with("0x") {
        return None;
    }
    let (_, rest) = rest.split_once(')')?;
    let mut out = Map::new();
    out.insert("symbol".into(), symbol.into());
    let rest = rest.trim();
    if let Some(offset) = rest.strip_prefix("+ ").and_then(|o| o.parse::<u64>().ok()) {
        out.insert("offset".into(), offset.into());
    }
    if let Some((file, line)) = rest.strip_prefix('(').and_then(|r| r.strip_suffix(')')).and_then(|r| r.rsplit_once(':'))
    {
        // `/<compiler-generated>:0` and line 0 (generated code such as `main`) have no line to open
        match line.parse::<u64>() {
            Ok(line) if line > 0 && !file.starts_with("/<") => {
                out.insert("file".into(), file.into());
                out.insert("line".into(), line.into());
            }
            _ => {}
        }
    }
    Some(Value::Object(out))
}

/// Of the project's files with the same name, the one whose path shares the
/// longest tail with `file` (the path on the machine that built the app).
pub fn best_match(file: &str, candidates: &[String]) -> Option<String> {
    let want: Vec<&str> = file.rsplit('/').collect();
    candidates
        .iter()
        .map(|c| (c.rsplit('/').zip(&want).take_while(|(a, b)| a == *b).count(), c))
        .filter(|(n, _)| *n > 0)
        .max_by_key(|(n, _)| *n)
        .map(|(_, c)| c.clone())
}

/// dSYM bundles that may belong to image `name` under Xcode's folders:
/// `DerivedData/*/Build/Products/*/<name>.*.dSYM` and
/// `Archives/*/*.xcarchive/dSYMs/<name>.*.dSYM`. Folders it can't read are skipped.
fn xcode_dsyms(name: &str) -> Vec<String> {
    let dirs = |path: &str| -> Vec<String> {
        fs::read_dir(path)
            .map(|e| e.into_iter().map(|e| format!("{path}/{}", e.name)).collect())
            .unwrap_or_default()
    };
    let wanted = |path: &String| {
        let file = path.rsplit('/').next().unwrap_or_default();
        file.ends_with(".dSYM") && (file.strip_prefix(name).is_some_and(|r| r.starts_with('.')))
    };
    let mut out = Vec::new();
    for project in dirs(&format!("{XCODE}/DerivedData")) {
        for config in dirs(&format!("{project}/Build/Products")) {
            out.extend(dirs(&config).into_iter().filter(wanted));
        }
    }
    for day in dirs(&format!("{XCODE}/Archives")) {
        for archive in dirs(&day) {
            out.extend(dirs(&format!("{archive}/dSYMs")).into_iter().filter(wanted));
        }
    }
    out
}

fn run(program: &str, args: &[String]) -> Result<String, Error> {
    let out = host::run_process(program, args, None)?;
    Ok(out.stdout)
}

/// The DWARF binary for `uuid` among dSYM bundles (or DWARF files), checked with `dwarfdump --uuid`.
fn dwarf_in(uuid: &str, candidates: &[String]) -> Result<Option<String>, Error> {
    if candidates.is_empty() {
        return Ok(None);
    }
    let mut args = vec!["--uuid".to_owned()];
    args.extend(candidates.iter().take(64).cloned());
    // dwarfdump exits non-zero when one of the paths is not Mach-O; its stdout still lists the rest
    let text = run("dwarfdump", &args)?;
    Ok(parse_dwarfdump(&text).into_iter().find(|(u, _, _)| u == uuid).map(|(_, _, p)| p))
}

fn str_of<'a>(m: &'a Value, key: &str) -> Result<&'a str, Error> {
    m[key].as_str().ok_or_else(|| Error::Invalid(format!("missing {key}")))
}

impl CrashLog {
    fn post(msg: Value) {
        let _ = host::post_view_message(VIEW, &msg.to_string());
    }

    /// Spotlight first (it indexes dSYM UUIDs), then Xcode's folders.
    fn find_dwarf(&mut self, uuid: &str, name: &str) -> Result<Option<String>, Error> {
        if let Some(p) = self.dwarf.get(uuid) {
            return Ok(Some(p.clone()));
        }
        let query = format!("com_apple_xcode_dsym_uuids == {uuid}");
        // Without `process:mdfind` (or with Spotlight off) Xcode's folders are still searched
        let spotlight: Vec<String> = run("mdfind", &[query]).unwrap_or_default().lines().map(str::to_owned).collect();
        let found = match dwarf_in(uuid, &spotlight)? {
            Some(p) => Some(p),
            None => dwarf_in(uuid, &xcode_dsyms(name))?,
        };
        if let Some(p) = &found {
            self.dwarf.insert(uuid.to_owned(), p.clone());
        }
        Ok(found)
    }

    /// `req`: `{ uuid, name, arch, base, addresses }` from the page.
    fn symbolicate(&mut self, doc: &Value, req: &Value) -> Result<(), Error> {
        let uuid = str_of(req, "uuid")?.to_uppercase();
        let name = str_of(req, "name")?;
        let Some(dwarf) = self.find_dwarf(&uuid, name)? else {
            Self::post(json!({ "op": "missing", "doc": doc, "uuid": uuid }));
            return Ok(());
        };
        self.atos(doc, req, &uuid, &dwarf)
    }

    fn atos(&self, doc: &Value, req: &Value, uuid: &str, dwarf: &str) -> Result<(), Error> {
        let addresses: Vec<u64> = req["addresses"].as_array().into_iter().flatten().filter_map(Value::as_u64).collect();
        let base = req["base"].as_u64().ok_or_else(|| Error::Invalid("missing base".into()))?;
        let mut args = vec!["-fullPath".to_owned()];
        if let Some(arch) = req["arch"].as_str().filter(|a| !a.is_empty()) {
            args.extend(["-arch".to_owned(), arch.to_owned()]);
        }
        args.extend(["-o".to_owned(), dwarf.to_owned(), "-l".to_owned(), format!("{base:#x}")]);
        args.extend(addresses.iter().map(|a| format!("{a:#x}")));
        let out = host::run_process("atos", &args, None)?;
        if out.status != Some(0) {
            return Err(Error::Failed(format!("atos: {}", out.stderr.trim())));
        }
        let mut symbols = Map::new();
        for (address, line) in addresses.iter().zip(out.stdout.lines()) {
            if let Some(s) = parse_atos_line(line) {
                symbols.insert(format!("{address:#x}"), s);
            }
        }
        let dsym = dwarf.split("/Contents/Resources/DWARF/").next().unwrap_or(dwarf);
        Self::post(json!({ "op": "symbols", "doc": doc, "uuid": uuid, "dsym": dsym, "symbols": symbols }));
        Ok(())
    }

    /// The user picks a dSYM for one image; it must have the image's UUID.
    fn choose(&mut self, doc: &Value, req: &Value) -> Result<(), Error> {
        let uuid = str_of(req, "uuid")?.to_uppercase();
        let dialog = FileDialog {
            save: false,
            name: None,
            filters: vec![FileFilter { name: "dSYM".into(), extensions: vec!["dSYM".into()] }],
        };
        let title = format!("Choose the dSYM of {}", str_of(req, "name")?);
        let Some(path) = host::pick_file(&title, &dialog)? else { return Ok(()) };
        match dwarf_in(&uuid, &[path.clone()])? {
            Some(dwarf) => {
                self.dwarf.insert(uuid.clone(), dwarf.clone());
                self.atos(doc, req, &uuid, &dwarf)
            }
            None => {
                let has: Vec<String> = parse_dwarfdump(&run("dwarfdump", &["--uuid".into(), path.clone()])?)
                    .into_iter()
                    .map(|(u, a, _)| format!("{u} ({a})"))
                    .collect();
                let has = if has.is_empty() { "no UUID".to_owned() } else { has.join(", ") };
                Err(Error::Invalid(format!("{path} has {has}, the report needs {uuid}")))
            }
        }
    }

    /// `files` → the project file each is (absolute path in the project, or the
    /// same name with the longest matching path tail). Files not in the project are left out.
    fn resolve(doc: &Value, files: &[Value], ctx: &Invocation) -> Result<(), Error> {
        let mut out = Map::new();
        if let Some(project) = ctx.project() {
            let root = project.root()?;
            for file in files.iter().filter_map(Value::as_str).take(256) {
                let found = if file.starts_with(&format!("{root}/")) && project.stat(file).is_ok() {
                    Some(file.to_owned())
                } else {
                    let name = file.rsplit('/').next().unwrap_or(file);
                    best_match(file, &project.find_files(&format!("**/{name}"), 50).unwrap_or_default())
                };
                if let Some(p) = found {
                    out.insert(file.to_owned(), p.into());
                }
            }
        }
        Self::post(json!({ "op": "resolved", "doc": doc, "files": out }));
        Ok(())
    }

    fn on_message(&mut self, m: &Value, ctx: &Invocation) -> Result<(), Error> {
        let doc = &m["doc"];
        match m["op"].as_str().unwrap_or_default() {
            "symbolicate" => {
                for req in m["requests"].as_array().into_iter().flatten() {
                    if let Err(e) = self.symbolicate(doc, req) {
                        Self::post(json!({ "op": "error", "doc": doc, "uuid": req["uuid"], "message": e.to_string() }));
                    }
                }
            }
            "choose" => self.choose(doc, &m["request"])?,
            "resolve" => Self::resolve(doc, m["files"].as_array().map_or(&[][..], Vec::as_slice), ctx)?,
            // `line` is 1-based, as in the report
            "open" => host::open_location(str_of(m, "path")?, m["line"].as_u64().unwrap_or(1).saturating_sub(1) as u32, 0)?,
            "copy" => host::copy_to_clipboard(str_of(m, "text")?)?,
            _ => {}
        }
        Ok(())
    }
}

impl Views for CrashLog {
    fn render(&mut self, _view: &str, _viewport: Option<Viewport>, _ctx: &Invocation) -> Result<View, Error> {
        // A web view: the page draws everything.
        Ok(View::message(""))
    }

    fn handle(&mut self, view: &str, event: ViewEvent, ctx: &Invocation) -> Result<(), Error> {
        let ViewEvent::Message(text) = event else { return Ok(()) };
        if view != VIEW {
            return Ok(());
        }
        let Ok(m) = serde_json::from_str::<Value>(&text) else { return Ok(()) };
        if let Err(e) = self.on_message(&m, ctx) {
            Self::post(json!({ "op": "error", "doc": m["doc"], "message": e.to_string() }));
        }
        Ok(())
    }
}

register_plugin!(CrashLog, views);

#[cfg(test)]
mod tests {
    use super::*;

    // Real output of dwarfdump and atos for the throwaway app the fixtures come from.
    #[test]
    fn reports_newest_first() {
        let got = newest_first(vec![("a.ips".into(), 1), ("c.crash".into(), 3), ("b.ips".into(), 3)]);
        assert_eq!(got, ["b.ips", "c.crash", "a.ips"]);
    }

    #[test]
    fn dwarfdump_lines() {
        let text = "UUID: D1C9D461-F647-39DC-88A2-B9CA521FBBC4 (arm64) /dd/Crashy.app.dSYM/Contents/Resources/DWARF/Crashy\n\
                    error: /nonexist: No such file or directory\n";
        assert_eq!(
            parse_dwarfdump(text),
            [(
                "D1C9D461-F647-39DC-88A2-B9CA521FBBC4".to_owned(),
                "arm64".to_owned(),
                "/dd/Crashy.app.dSYM/Contents/Resources/DWARF/Crashy".to_owned()
            )]
        );
    }

    #[test]
    fn atos_lines() {
        assert_eq!(
            parse_atos_line("Order.price(at:) (in Crashy) (/src/Crashy/Sources/Order.swift:20)"),
            Some(json!({ "symbol": "Order.price(at:)", "file": "/src/Crashy/Sources/Order.swift", "line": 20 }))
        );
        assert_eq!(
            parse_atos_line("thunk for @escaping @callee_guaranteed () -> () (in Crashy) (/<compiler-generated>:0)"),
            Some(json!({ "symbol": "thunk for @escaping @callee_guaranteed () -> ()" }))
        );
        assert_eq!(parse_atos_line("main (in Crashy) + 12"), Some(json!({ "symbol": "main", "offset": 12 })));
        assert_eq!(parse_atos_line("0x0000000100019999 (in Crashy)"), None);
        assert_eq!(parse_atos_line("garbage"), None);
        assert_eq!(
            parse_atos_line("main (in Crashy) (/src/CrashyApp.swift:0)"),
            Some(json!({ "symbol": "main" }))
        );
    }

    #[test]
    fn project_file_by_longest_tail() {
        let c = vec!["/p/Tests/Order.swift".to_owned(), "/p/Crashy/Sources/Order.swift".to_owned()];
        assert_eq!(best_match("/build/Crashy/Sources/Order.swift", &c).as_deref(), Some("/p/Crashy/Sources/Order.swift"));
        assert!(best_match("Order.swift", &c).is_some(), "a bare name matches any file of that name");
        assert_eq!(best_match("/x/Other.swift", &c), None);
    }
}
