import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  applySymbols,
  isAppImage,
  normalizeUuid,
  orderedThreads,
  parseReport,
  symbolicationRequests,
  toText,
} from "./report.ts";

// 测试数据来自一个故意越界崩溃的临时 App（Order.price(at:)），在模拟器上运行产生
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const UUID = "D1C9D461-F647-39DC-88A2-B9CA521FBBC4";

test(".ips: exception, crashed thread first, app frames unsymbolicated", () => {
  const r = parseReport(fixture("crashy.ips"));
  assert.equal(r.format, "ips");
  assert.equal(r.process, "Crashy");
  assert.equal(r.exceptionType, "EXC_BREAKPOINT (SIGTRAP)");
  assert.equal(r.exceptionCodes, "0x0000000000000001, 0x00000001c16c48c0");
  const [crashed, ...rest] = orderedThreads(r);
  assert.equal(crashed.crashed, true);
  assert.equal(crashed.queue, "com.apple.main-thread");
  assert.ok(rest.every((t) => !t.crashed));
  const f4 = crashed.frames[4];
  assert.deepEqual(f4, { image: "Crashy", address: 0x104980000 + 8816 });
  // 系统帧保持报告里的样子
  assert.equal(crashed.frames[3].symbol, "Array.subscript.getter");
  assert.equal(crashed.frames[3].offset, 84);
  assert.equal(r.images[0].uuid, UUID);
});

test(".ips already symbolicated by the system: file and line", () => {
  const r = parseReport(fixture("crashy-symbolicated.ips"));
  const f = r.threads[0].frames[4];
  assert.deepEqual([f.symbol, f.file, f.line], ["Order.price(at:)", "Order.swift", 20]);
  // `/<compiler-generated>` 不当文件
  assert.equal(r.threads[0].frames[8].file, undefined);
  assert.deepEqual(symbolicationRequests(r, isAppImage), [], "frames that have a symbol stay as reported");
});

test(".crash text parses to the same threads and images as the .ips", () => {
  const ips = parseReport(fixture("crashy.ips"));
  const crash = parseReport(fixture("crashy.crash"));
  assert.equal(crash.format, "crash");
  assert.equal(crash.exceptionType, ips.exceptionType);
  assert.equal(crash.exceptionCodes, ips.exceptionCodes);
  assert.deepEqual(
    crash.threads.map((t) => [t.index, t.crashed, t.queue, t.frames]),
    ips.threads.map((t) => [t.index, t.crashed, t.queue, t.frames]),
  );
  const real = ips.images.filter((i) => i.uuid);
  assert.deepEqual(
    crash.images.map((i) => [i.name, i.uuid, i.base, i.arch]),
    real.map((i) => [i.name, i.uuid, i.base, i.arch]),
  );
});

test("Apple's own .crash layout (tab, short addresses, file:line)", () => {
  const text = [
    "Process:               Crashy [4242]",
    "Exception Type:  EXC_BAD_ACCESS (SIGSEGV)",
    "Crashed Thread:        1",
    "",
    "Thread 0:",
    "0   libsystem_kernel.dylib        \t0x1e8a0c1b0 mach_msg2_trap + 8",
    "",
    "Thread 1 name:  worker",
    "Thread 1 Crashed:",
    "0   My App                        \t0x104982270 Order.price(at:) + 76 (Order.swift:20)",
    "1   My App                        \t0x104982094 0x104980000 + 8340",
    "",
    "Binary Images:",
    "       0x104980000 -        0x104983fff My App arm64  <d1c9d461f64739dc88a2b9ca521fbbc4> /private/var/containers/Bundle/Application/X/My App.app/My App",
  ].join("\n");
  const r = parseReport(text);
  assert.equal(r.process, "Crashy");
  const [t] = orderedThreads(r);
  assert.deepEqual([t.index, t.name], [1, "worker"]);
  assert.deepEqual(t.frames[0], {
    image: "My App",
    address: 0x104982270,
    symbol: "Order.price(at:)",
    offset: 76,
    file: "Order.swift",
    line: 20,
  });
  assert.equal(r.images[0].name, "My App");
  assert.deepEqual(symbolicationRequests(r, isAppImage), [
    { uuid: UUID, name: "My App", arch: "arm64", base: 0x104980000, addresses: [0x104982093] },
  ]);
});

test("symbolication requests: app images only, each address once; results fill the frames", () => {
  const r = parseReport(fixture("crashy.ips"));
  const reqs = symbolicationRequests(r, isAppImage);
  assert.equal(reqs.length, 1);
  assert.deepEqual([reqs[0].uuid, reqs[0].arch, reqs[0].base], [UUID, "arm64", 0x104980000]);
  assert.equal(reqs[0].addresses.length, 7);
  // 第 0 帧以外是返回地址：按地址 - 1 查（frame 4 在 0x104982270）
  assert.ok(reqs[0].addresses.includes(0x10498226f) && !reqs[0].addresses.includes(0x104982270));
  const filled = applySymbols(r, UUID, {
    "0x10498226f": { symbol: "Order.price(at:)", offset: 76, file: "/src/Crashy/Sources/Order.swift", line: 20 },
  });
  assert.equal(filled.threads[0].frames[4].file, "/src/Crashy/Sources/Order.swift");
  assert.equal(r.threads[0].frames[4].file, undefined, "the original report is unchanged");
  assert.match(toText(filled), /4 {3}Crashy {15}0x0000000104982270 Order\.price\(at:\) \+ 76 \(Order\.swift:20\)/);
  // atos 给了行号时没有偏移：复制出的文本再解析回来还是一样
  const atos = applySymbols(r, UUID, { "0x104982093": { symbol: "Order.total()", file: "/src/Order.swift", line: 14 } });
  const again = parseReport(toText(atos)).threads[0].frames[5];
  assert.deepEqual(again, { image: "Crashy", address: 0x104982094, symbol: "Order.total()", file: "Order.swift", line: 14 });
});

test("uuids and garbage", () => {
  assert.equal(normalizeUuid("d1c9d461f64739dc88a2b9ca521fbbc4"), UUID);
  assert.equal(normalizeUuid("00000000-0000-0000-0000-000000000000"), "");
  assert.throws(() => parseReport("hello"), /no threads/);
});
