/** 崩溃报告的解析与输出：`.ips`（iOS 15+，一行 JSON 头 + JSON 正文）和旧版 `.crash` 文本。 */

export interface Frame {
  /** 镜像名（`Crashy`、`libswiftCore.dylib`）。 */
  image: string;
  /** 运行时地址。 */
  address: number;
  symbol?: string;
  /** 距符号起点的字节数。 */
  offset?: number;
  file?: string;
  line?: number;
}

export interface Thread {
  index: number;
  name?: string;
  queue?: string;
  crashed: boolean;
  frames: Frame[];
}

export interface BinaryImage {
  name: string;
  /** 大写、带连字符：`D1C9D461-F647-39DC-88A2-B9CA521FBBC4`。 */
  uuid: string;
  arch: string;
  base: number;
  size: number;
  path: string;
}

export interface Report {
  format: "ips" | "crash";
  process: string;
  identifier?: string;
  version?: string;
  os?: string;
  date?: string;
  exceptionType: string;
  exceptionCodes?: string;
  termination?: string;
  /** Application Specific Information（断言信息等）。 */
  notes: string[];
  threads: Thread[];
  images: BinaryImage[];
}

/** 一个 UUID 的规范写法：大写、8-4-4-4-12。`.crash` 里是 32 位小写不带连字符。 */
export function normalizeUuid(raw: string): string {
  const hex = raw.replace(/-/g, "").toUpperCase();
  // 全 0 是报告里占位的 `???` 镜像
  if (!/^[0-9A-F]{32}$/.test(hex) || /^0+$/.test(hex)) return "";
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** `.ips` 的第一行是 JSON 头，第二行起是 JSON；不是这个格式就当旧版文本解析。 */
export function parseReport(text: string): Report {
  const nl = text.indexOf("\n");
  if (text.trimStart().startsWith("{") && nl > 0) {
    try {
      return parseIps(JSON.parse(text.slice(0, nl)), JSON.parse(text.slice(nl + 1)));
    } catch {
      // 头或正文不是 JSON：继续按文本解析
    }
  }
  return parseCrash(text);
}

function parseIps(head: any, body: any): Report {
  if (!body || !Array.isArray(body.threads)) throw new Error("not a crash report: no threads");
  const images: BinaryImage[] = (body.usedImages ?? []).map((i: any) => ({
    name: i.name ?? "???",
    uuid: normalizeUuid(i.uuid ?? ""),
    arch: i.arch ?? "",
    base: i.base ?? 0,
    size: i.size ?? 0,
    path: i.path ?? "",
  }));
  const ex = body.exception ?? {};
  const term = body.termination;
  const threads: Thread[] = body.threads.map((t: any, index: number) => ({
    index,
    name: t.name,
    queue: t.queue,
    crashed: t.triggered === true || body.faultingThread === index,
    frames: (t.frames ?? []).map((f: any): Frame => {
      const img = images[f.imageIndex];
      const frame: Frame = { image: img?.name ?? "???", address: (img?.base ?? 0) + (f.imageOffset ?? 0) };
      if (f.symbol) {
        frame.symbol = f.symbol;
        frame.offset = f.symbolLocation;
      }
      // `/<compiler-generated>` 不是能打开的文件
      if (f.sourceFile && !f.sourceFile.startsWith("/<")) {
        frame.file = f.sourceFile;
        frame.line = f.sourceLine;
      }
      return frame;
    }),
  }));
  const asi = body.asi ? Object.values(body.asi).flat().map(String) : [];
  const exType = [ex.type, ex.signal && `(${ex.signal})`].filter(Boolean).join(" ");
  return {
    format: "ips",
    process: body.procName ?? head.app_name ?? head.name ?? "?",
    identifier: body.bundleInfo?.CFBundleIdentifier ?? head.bundleID,
    version: head.app_version
      ? `${head.app_version}${head.build_version ? ` (${head.build_version})` : ""}`
      : undefined,
    os: head.os_version,
    date: body.captureTime ?? head.timestamp,
    exceptionType: exType || "Unknown",
    exceptionCodes: ex.codes,
    termination: term ? [term.namespace, term.code, term.indicator].filter((x) => x !== undefined).join(" ") : undefined,
    notes: [ex.subtype, ...asi].filter(Boolean),
    threads,
    images,
  };
}

// `0   Crashy   0x0000000104990270 0x10498c000 + 17008` 或 `… 0x… Order.price(at:) + 76 (Order.swift:20)`
const FRAME = /^\d+\s+(.+?)\s+(0x[0-9a-fA-F]+)\s+(.*)$/;
// `0x10498c000 - 0x10498ffff Crashy arm64  <d1c9d461f64739dc88a2b9ca521fbbc4> /path/Crashy`
const IMAGE = /^\s*(0x[0-9a-fA-F]+)\s+-\s+(0x[0-9a-fA-F]+)\s+\+?(.+?)\s+(\S+)\s+<([0-9a-fA-F-]+)>\s*(.*)$/;
const THREAD = /^Thread (\d+)( Crashed)?:+(?:\s*Dispatch queue:\s*(.*))?$/;

function parseCrash(text: string): Report {
  const lines = text.split(/\r?\n/);
  const field = (name: string) => {
    const l = lines.find((l) => l.startsWith(`${name}:`));
    return l?.slice(name.length + 1).trim() || undefined;
  };
  const threads: Thread[] = [];
  const images: BinaryImage[] = [];
  const notes: string[] = [];
  let current: Thread | undefined;
  let section: "none" | "asi" | "images" = "none";
  const names = new Map<number, string>();
  for (const line of lines) {
    if (line.startsWith("Application Specific Information:")) {
      section = "asi";
      continue;
    }
    if (line.startsWith("Binary Images:")) {
      section = "images";
      current = undefined;
      continue;
    }
    if (section === "asi") {
      if (line.trim() === "") section = "none";
      else notes.push(line.trim());
      continue;
    }
    if (section === "images") {
      const m = IMAGE.exec(line);
      if (m) {
        const base = parseInt(m[1], 16);
        images.push({
          name: m[3],
          arch: m[4],
          uuid: normalizeUuid(m[5]),
          base,
          size: parseInt(m[2], 16) - base + 1,
          path: m[6],
        });
      }
      continue;
    }
    const name = /^Thread (\d+) name:\s*(.*)$/.exec(line);
    if (name) {
      names.set(Number(name[1]), name[2]);
      continue;
    }
    const t = THREAD.exec(line);
    if (t) {
      current = { index: Number(t[1]), crashed: !!t[2], queue: t[3]?.trim(), frames: [] };
      threads.push(current);
      continue;
    }
    if (line.trim() === "") {
      current = undefined;
      continue;
    }
    const f = current && FRAME.exec(line);
    if (current && f) current.frames.push(parseFrameRest(f[1], parseInt(f[2], 16), f[3]));
  }
  for (const t of threads) t.name = names.get(t.index);
  const crashedIndex = Number(field("Triggered by Thread") ?? field("Crashed Thread") ?? NaN);
  for (const t of threads) if (t.index === crashedIndex) t.crashed = true;
  if (threads.length === 0) throw new Error("not a crash report: no threads");
  return {
    format: "crash",
    process: field("Process")?.replace(/\s*\[\d+\]$/, "") ?? "?",
    identifier: field("Identifier"),
    version: field("Version"),
    os: field("OS Version"),
    date: field("Date/Time"),
    exceptionType: field("Exception Type") ?? "Unknown",
    exceptionCodes: field("Exception Codes"),
    termination: field("Termination Reason"),
    notes,
    threads,
    images,
  };
}

function parseFrameRest(image: string, address: number, rest: string): Frame {
  const frame: Frame = { image, address };
  // 没符号化：`0x10498c000 + 17008`
  if (/^0x[0-9a-fA-F]+ \+ \d+$/.test(rest)) return frame;
  // `symbol + 76 (Order.swift:20)`；atos 给了行号时没有偏移：`symbol (Order.swift:20)`
  const m = /^(.*?)(?: \+ (\d+))?(?: \((.+):(\d+)\))?$/.exec(rest)!;
  frame.symbol = m[1];
  if (m[2]) frame.offset = Number(m[2]);
  if (m[3]) {
    frame.file = m[3];
    frame.line = Number(m[4]);
  }
  return frame;
}

/** 崩溃的线程排第一，其余按原顺序。 */
export function orderedThreads(r: Report): Thread[] {
  return [...r.threads.filter((t) => t.crashed), ...r.threads.filter((t) => !t.crashed)];
}

/** 帧所在的镜像（按地址落在哪个镜像范围里，名字相同时优先）。 */
export function imageOf(r: Report, f: Frame): BinaryImage | undefined {
  return (
    r.images.find((i) => i.name === f.image && f.address >= i.base && (!i.size || f.address < i.base + i.size)) ??
    r.images.find((i) => i.name === f.image)
  );
}

/** 一个镜像要符号化的地址：没有符号的帧（已有符号的帧保持原样）。 */
export interface SymbolicationRequest {
  uuid: string;
  name: string;
  arch: string;
  base: number;
  addresses: number[];
}

/** 需要 atos 的帧，按镜像分组；只看 `isApp` 认可的镜像（系统镜像保持原样）。 */
export function symbolicationRequests(r: Report, isApp: (i: BinaryImage) => boolean): SymbolicationRequest[] {
  const out = new Map<string, SymbolicationRequest>();
  for (const t of r.threads) {
    for (const [i, f] of t.frames.entries()) {
      if (f.symbol) continue;
      const img = imageOf(r, f);
      if (!img || !img.uuid || !isApp(img)) continue;
      let req = out.get(img.uuid);
      if (!req) {
        req = { uuid: img.uuid, name: img.name, arch: img.arch, base: img.base, addresses: [] };
        out.set(img.uuid, req);
      }
      const a = lookupAddress(f, i);
      if (!req.addresses.includes(a)) req.addresses.push(a);
    }
  }
  return [...out.values()];
}

/**
 * App 自己的镜像：路径在 App 包、模拟器的数据目录、或开发机上（不在系统目录）。
 * ponytail: 按路径猜；系统镜像路径都在 /System、/usr/lib、/Volumes（模拟器运行时）、/Library/Developer 下。
 */
export function isAppImage(i: BinaryImage): boolean {
  if (/\.app\//.test(i.path)) return true;
  return !/^(\/System\/|\/usr\/lib\/|\/Volumes\/|\/Library\/Developer\/|\/private\/preboot\/|\/Applications\/Xcode)/.test(i.path) && i.path !== "";
}

/** atos 的结果：地址 → 符号、文件、行。 */
export interface Symbolicated {
  symbol: string;
  offset?: number;
  file?: string;
  line?: number;
}

/** 把 atos 的结果填进报告（返回新报告，原报告不变）。 */
export function applySymbols(r: Report, uuid: string, symbols: Record<string, Symbolicated>): Report {
  const threads = r.threads.map((t) => ({
    ...t,
    frames: t.frames.map((f, i) => {
      if (f.symbol || imageOf(r, f)?.uuid !== uuid) return f;
      const s = symbols[hex(lookupAddress(f, i))];
      return s ? { ...f, ...s } : f;
    }),
  }));
  return { ...r, threads };
}

/** 第 0 帧是 PC；其余是返回地址，指向调用的下一条指令，减 1 才落在调用那一行（和 Apple 的符号化一致）。 */
function lookupAddress(f: Frame, index: number): number {
  return index === 0 ? f.address : f.address - 1;
}

export function hex(n: number, width = 0): string {
  return `0x${n.toString(16).padStart(width, "0")}`;
}

/** 文件名（atos 给的是完整路径，界面里只显示最后一段）。 */
export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** 旧版 `.crash` 布局的文本（复制用；符号化后的结果也写进去）。 */
export function toText(r: Report): string {
  const out: string[] = [];
  const kv = (k: string, v?: string) => v && out.push(`${k}:`.padEnd(Math.max(20, k.length + 2)) + v);
  kv("Process", r.process);
  kv("Identifier", r.identifier);
  kv("Version", r.version);
  kv("Date/Time", r.date);
  kv("OS Version", r.os);
  out.push("");
  kv("Exception Type", r.exceptionType);
  kv("Exception Codes", r.exceptionCodes);
  kv("Termination Reason", r.termination);
  const crashed = r.threads.find((t) => t.crashed);
  if (crashed) kv("Triggered by Thread", String(crashed.index));
  if (r.notes.length) out.push("", "Application Specific Information:", ...r.notes);
  const width = Math.max(0, ...r.threads.flatMap((t) => t.frames.map((f) => f.image.length))) + 3;
  for (const t of r.threads) {
    out.push("");
    if (t.name) out.push(`Thread ${t.index} name: ${t.name}`);
    out.push(`Thread ${t.index}${t.crashed ? " Crashed" : ""}:${t.queue ? `: Dispatch queue: ${t.queue}` : ""}`);
    t.frames.forEach((f, i) => {
      let rest: string;
      if (f.symbol) {
        rest = f.symbol + (f.offset !== undefined ? ` + ${f.offset}` : "");
        if (f.file) rest += ` (${baseName(f.file)}:${f.line ?? 0})`;
      } else {
        const img = imageOf(r, f);
        rest = img ? `${hex(img.base)} + ${f.address - img.base}` : hex(f.address);
      }
      out.push(`${String(i).padEnd(4)}${f.image.padEnd(width)}${hex(f.address, 16)} ${rest}`);
    });
  }
  out.push("", "Binary Images:");
  for (const i of r.images) {
    if (!i.uuid) continue;
    const end = hex(i.base + Math.max(i.size, 1) - 1);
    out.push(
      `${hex(i.base).padStart(18)} - ${end.padStart(18)} ${i.name} ${i.arch}  <${i.uuid.replace(/-/g, "").toLowerCase()}> ${i.path}`,
    );
  }
  return `${out.join("\n")}\n`;
}
