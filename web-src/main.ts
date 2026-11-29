import {
  type BinaryImage,
  type Report,
  type SymbolicationRequest,
  type Symbolicated,
  applySymbols,
  baseName,
  hex,
  imageOf,
  isAppImage,
  orderedThreads,
  parseReport,
  symbolicationRequests,
  toText,
} from "./report.ts";

/** 页面里 `window.openidea` 中本插件用到的部分。 */
interface OpenIdea {
  document: { get(): Promise<{ text: string; name?: string }>; onChange(fn: (d: { text: string }) => void): void };
  postMessage(text: string): void;
  onMessage(fn: (text: string) => void): void;
}
const openidea = (window as unknown as { openidea: OpenIdea }).openidea;

// 同一个插件的消息会发给所有打开的报告：用 doc 区分
const doc = Math.random().toString(36).slice(2);
const send = (msg: object) => openidea.postMessage(JSON.stringify({ ...msg, doc }));

const $ = (id: string) => document.getElementById(id)!;
const status = $("status");
const main = $("main");

let report: Report | undefined;
/** 还没找到 dSYM 的镜像（UUID → 请求）。 */
const missing = new Map<string, SymbolicationRequest>();
/** 报告里的源文件 → 项目里的文件。 */
const resolved = new Map<string, string>();
const asked = new Set<string>();
let pending = 0;
let dsyms: string[] = [];
let errors: string[] = [];

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}

function load(text: string) {
  try {
    report = parseReport(text);
  } catch (e) {
    report = undefined;
    main.replaceChildren(el("div", { className: "error" }, `Not a crash report: ${(e as Error).message}`));
    return;
  }
  missing.clear();
  dsyms = [];
  errors = [];
  const requests = symbolicationRequests(report, isAppImage);
  pending = requests.length;
  if (requests.length) send({ op: "symbolicate", requests });
  render();
}

/** 让插件查一下报告里出现的源文件是否在项目里；查过的不再问。 */
function resolveFiles() {
  if (!report) return;
  const files = new Set(report.threads.flatMap((t) => t.frames.map((f) => f.file ?? "")).filter(Boolean));
  const fresh = [...files].filter((f) => !asked.has(f));
  fresh.forEach((f) => asked.add(f));
  if (fresh.length) send({ op: "resolve", files: fresh });
}

function render() {
  if (!report) return;
  const r = report;
  const parts: Node[] = [
    el("h1", { textContent: r.process }),
    el("div", {
      className: "meta",
      textContent: [r.identifier, r.version, r.os, r.date].filter(Boolean).join(" · "),
    }),
  ];
  const ex = el("div", { className: "exception" }, el("div", { className: "type", textContent: r.exceptionType }));
  if (r.exceptionCodes) ex.append(el("div", { textContent: `Codes: ${r.exceptionCodes}` }));
  if (r.termination) ex.append(el("div", { textContent: `Termination: ${r.termination}` }));
  for (const n of r.notes) ex.append(el("div", { textContent: n }));
  parts.push(ex);

  if (missing.size) {
    const box = el("div", { className: "missing" });
    for (const req of missing.values()) {
      box.append(
        el(
          "div",
          {},
          `No dSYM found for ${req.name} (${req.uuid}, ${req.arch}). `,
          el("button", { textContent: "Choose dSYM…", onclick: () => send({ op: "choose", request: req }) }),
        ),
      );
    }
    parts.push(box);
  }

  for (const t of orderedThreads(r)) {
    const title = `Thread ${t.index}${t.crashed ? " Crashed" : ""}${t.name ? ` — ${t.name}` : ""}`;
    const summary = el("summary", {}, title);
    if (t.queue) summary.append(el("span", { className: "q", textContent: `  ${t.queue}` }));
    if (!t.frames.length) summary.append(el("span", { className: "q", textContent: "  (no frames)" }));
    const rows = t.frames.map((f, i) => {
      const img = imageOf(r, f);
      const app = !!img && isAppImage(img);
      const sym = el("td", { className: "sym" });
      if (f.symbol) sym.append(f.symbol + (f.offset !== undefined ? ` + ${f.offset}` : ""));
      else sym.append(el("span", { className: "addr", textContent: img ? `${hex(img.base)} + ${f.address - img.base}` : "" }));
      if (f.file) {
        const label = `${baseName(f.file)}:${f.line ?? 0}`;
        const target = resolved.get(f.file);
        sym.append("  ");
        sym.append(
          target
            ? el("a", { textContent: label, title: target, onclick: () => send({ op: "open", path: target, line: f.line }) })
            : el("span", { className: "addr", textContent: label, title: f.file }),
        );
      }
      return el(
        "tr",
        { className: app ? "app" : "sys" },
        el("td", { className: "n", textContent: String(i) }),
        el("td", { className: "img", textContent: f.image }),
        el("td", { className: "addr", textContent: hex(f.address, 16) }),
        sym,
      );
    });
    const d = el("details", { className: t.crashed ? "crashed" : "", open: t.crashed || r.threads.length <= 2 }, summary);
    if (rows.length) d.append(el("table", {}, ...rows));
    parts.push(d);
  }
  main.replaceChildren(...parts);

  const s: string[] = [];
  if (pending) s.push("Symbolicating…");
  if (dsyms.length) s.push(`Symbolicated with ${dsyms.map(baseName).join(", ")}`);
  s.push(...errors);
  status.textContent = s.join(" · ") || (r.format === "ips" ? "IPS crash report" : "Crash report");
  status.title = [...dsyms, ...errors].join("\n");
  resolveFiles();
}

openidea.onMessage((text) => {
  let m: {
    op?: string;
    doc?: string;
    uuid?: string;
    dsym?: string;
    message?: string;
    symbols?: Record<string, Symbolicated>;
    files?: Record<string, string>;
  };
  try {
    m = JSON.parse(text);
  } catch {
    return;
  }
  if (m.doc !== doc || !report) return;
  const req = m.uuid ? symbolicationRequests(report, (i: BinaryImage) => i.uuid === m.uuid)[0] : undefined;
  switch (m.op) {
    case "symbols":
      report = applySymbols(report, m.uuid!, m.symbols ?? {});
      missing.delete(m.uuid!);
      if (m.dsym && !dsyms.includes(m.dsym)) dsyms.push(m.dsym);
      pending = Math.max(0, pending - 1);
      break;
    case "missing":
      if (req) missing.set(m.uuid!, req);
      pending = Math.max(0, pending - 1);
      break;
    case "resolved":
      for (const [k, v] of Object.entries(m.files ?? {})) resolved.set(k, v);
      break;
    case "error":
      if (m.uuid) {
        if (req) missing.set(m.uuid, req);
        pending = Math.max(0, pending - 1);
      }
      errors = [m.message ?? "error"];
      break;
    default:
      return;
  }
  render();
});

$("copy").onclick = () => {
  if (report) send({ op: "copy", text: toText(report) });
};

openidea.document.get().then((d) => load(d.text));
openidea.document.onChange((d) => load(d.text));
