import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexRuntimeClampStatePath, persistEffortClamp, type EffortClampDiagnostic } from "../../src/codex/runtime";
import { clampCatalogModelsToCodexSupport, clampCatalogModelsToObservedCodexSupport, codexSupportedReasoningEfforts, supportedCodexReasoningEffortsFromObservedCatalog } from "../../src/codex/catalog/effort";
import { assessClientCatalogCompatibility } from "../../src/client/catalog-compatibility";
import { resetBundledCatalogCacheForTests } from "../../src/codex/catalog/bundled";
import { resetCodexRuntimeResolveCacheForTests } from "../../src/codex/runtime";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const roots: string[] = [];
const home = () => { const root = mkdtempSync(join(tmpdir(), "ocx-clamp-notice-")); roots.push(root); return root; };
const diagnostic = (): EffortClampDiagnostic => ({ runtimePath: "/fixture/codex", runtimeVersion: "0.162.1",
  removedEfforts: ["minimal", "xhigh"], affectedModels: ["fixture/a", "fixture/b"] });
afterEach(() => {
  resetBundledCatalogCacheForTests();
  resetCodexRuntimeResolveCacheForTests();
  for (const root of roots.splice(0)) removeTreeWithRetry(root);
});

test("unchanged clamp sets preserve file bytes, inode and timestamp across observations", () => {
  const configDir = home();
  persistEffortClamp(diagnostic(), { configDir, now: () => 1_800_000_000_000 });
  const path = codexRuntimeClampStatePath(configDir);
  const before = readFileSync(path, "utf8"), stat = statSync(path);
  const reordered = { ...diagnostic(), removedEfforts: ["xhigh", "minimal", "minimal"], affectedModels: ["fixture/b", "fixture/a"] };
  persistEffortClamp(reordered, { configDir, now: () => 1_800_000_001_000 });
  expect(readFileSync(path, "utf8")).toBe(before);
  expect(statSync(path).ino).toBe(stat.ino);
  expect(statSync(path).mtimeMs).toBe(stat.mtimeMs);
});

test.each(["runtimePath", "runtimeVersion", "removedEfforts", "affectedModels"] as const)(
  "a changed %s observation is persisted", field => {
    const configDir = home();
    const first = diagnostic();
    persistEffortClamp(first, { configDir, now: () => 1_800_000_000_000 });
    const next = { ...first, [field]: Array.isArray(first[field]) ? ["changed"] : "changed" } as EffortClampDiagnostic;
    persistEffortClamp(next, { configDir, now: () => 1_800_000_001_000 });
    const saved = JSON.parse(readFileSync(codexRuntimeClampStatePath(configDir), "utf8"));
    expect(saved[field]).toEqual(next[field]);
    expect(saved.updatedAt).toBe("2027-01-15T08:00:01.000Z");
  },
);

test("catalog clamp warns only on changes, preserves callbacks and can clear then warn again", () => {
  const configDir = home();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  let callbacks = 0;
  const deps = { configDir, platform: "linux" as const, env: { CODEX_CLI_PATH: "/fixture/codex", PATH: "" },
    existsSync: (path: string) => path === "/fixture/codex",
    execFileSync: (_file: string, args: readonly string[]) => args.includes("--version") ? "codex-cli 0.162.1" : JSON.stringify({ models: [{
      slug: "gpt-5.5", base_instructions: "fixture", default_reasoning_level: "medium",
      supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
    }] }),
    onEffortClamp: () => { callbacks++; },
  };
  const models = () => [{ slug: "fixture/a", default_reasoning_level: "minimal",
    supported_reasoning_levels: [{ effort: "minimal" }, { effort: "low" }, { effort: "high" }] }];
  const notices = () => warn.mock.calls.filter(call => String(call[0]).includes("Removed unsupported reasoning efforts"));
  try {
    clampCatalogModelsToCodexSupport(models(), deps);
    expect(notices()).toHaveLength(1);
    clampCatalogModelsToCodexSupport(models(), deps);
    expect(notices()).toHaveLength(1);
    expect(callbacks).toBe(2);
    expect(warn.mock.calls.some(call => String(call[0]).includes("Run ocx doctor"))).toBe(false);
    clampCatalogModelsToCodexSupport([], deps);
    clampCatalogModelsToCodexSupport(models(), deps);
    expect(notices()).toHaveLength(2);
  } finally { warn.mockRestore(); stderr.mockRestore(); }
});

test.each([
  [null, false],
  ["0.176.0", false],
  ["0.177.0-alpha.1", false],
  ["0.177.0", true],
  ["0.177.1", true],
] as const)("Codex %s checks persistent turn budget support even when its bundle predates Astra", (version, supported) => {
  const row = { slug: "gpt-6.3-astra", default_reasoning_level: "persistent",
    supported_reasoning_levels: [{ effort: "medium" }, { effort: "ultra" }, { effort: "persistent" }] };
  const other = { slug: "gpt-6.2-sol", base_instructions: "fixture", supported_reasoning_levels: [{ effort: "medium" }] };
  const deps = { commandCandidates: () => ["/fixture/codex"], selectedRuntime: { source: "environment" as const, version },
    platform: "linux" as const, existsSync: () => true, execFileSync: () => JSON.stringify({ models: [other] }) };
  clampCatalogModelsToCodexSupport([row, other], deps);
  expect(row.supported_reasoning_levels.map(level => level.effort)).toEqual(
    supported ? ["medium", "ultra", "persistent"] : ["medium", "ultra"]);
  expect(row.default_reasoning_level).toBe(supported ? "persistent" : "medium");
  expect(other.supported_reasoning_levels).toEqual([{ effort: "medium" }]);
});

test("client compatibility and multi-candidate probes handle persistent evidence boundaries", () => {
  const other = { slug: "gpt-6.2-sol", base_instructions: "fixture", supported_reasoning_levels: [{ effort: "medium" }] };
  const astraCatalog = JSON.stringify({
    models: [{ slug: "gpt-6.3-astra", supported_reasoning_levels: [{ effort: "medium" }, { effort: "persistent" }] }],
  });
  // Empty observed effort ladder stays unverified even on 0.177.0+.
  expect(supportedCodexReasoningEffortsFromObservedCatalog({ models: [{ slug: "gpt-6.2-sol" }] }, "0.177.1")).toBeNull();
  expect(assessClientCatalogCompatibility(astraCatalog, {
    supportedEfforts: () => supportedCodexReasoningEffortsFromObservedCatalog({ models: [{ slug: "gpt-6.2-sol" }] }, "0.177.1"),
  }).kind).toBe("unverified");

  // Nonempty observed ladder accepts persistent on 0.177.0+ and rejects it on older/unknown versions.
  expect(assessClientCatalogCompatibility(astraCatalog, {
    supportedEfforts: () => supportedCodexReasoningEffortsFromObservedCatalog({ models: [other] }, "0.177.1"),
  }).kind).toBe("compatible");
  expect(assessClientCatalogCompatibility(astraCatalog, {
    supportedEfforts: () => supportedCodexReasoningEffortsFromObservedCatalog({ models: [other] }, "0.176.0"),
  })).toMatchObject({ kind: "incompatible", unsupportedEfforts: ["persistent"] });
  expect(assessClientCatalogCompatibility(astraCatalog, {
    supportedEfforts: () => supportedCodexReasoningEffortsFromObservedCatalog({ models: [other] }, null),
  })).toMatchObject({ kind: "incompatible", unsupportedEfforts: ["persistent"] });

  // Multi-candidate probes do not attribute selectedRuntime.version to a fallback binary.
  const multi = codexSupportedReasoningEfforts({
    commandCandidates: () => ["/fixture/missing", "/fixture/fallback"],
    selectedRuntime: { source: "environment", version: "0.177.1" },
    platform: "linux",
    existsSync: () => true,
    execFileSync: file => {
      if (file === "/fixture/missing") throw new Error("ENOENT");
      return JSON.stringify({ models: [other] });
    },
  });
  expect(multi?.has("medium")).toBe(true);
  expect(multi?.has("persistent")).toBe(false);
});

function customEffortObserved() {
  return { models: [{
    slug: "gpt-5.5",
    base_instructions: "fixture",
    supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
      .map(effort => ({ effort })),
  }] };
}

test("Codex 0.138+ keeps provider-declared custom efforts and their defaults", () => {
  const rows = [
    { slug: "gpt-6.4", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "future" }],
      default_reasoning_level: "future" },
    { slug: "vendor/nova", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "future" }],
      default_reasoning_level: "high" },
    { slug: "vendor/only", supported_reasoning_levels: [{ effort: "future" }], default_reasoning_level: "future" },
  ];

  const supported = supportedCodexReasoningEffortsFromObservedCatalog(customEffortObserved(), "0.179.0");
  const clamp = clampCatalogModelsToObservedCodexSupport(rows, supported);

  expect(clamp).toEqual({ removedEfforts: [], affectedModels: [] });
  expect(rows.map(row => row.supported_reasoning_levels.map(level => level.effort))).toEqual([
    ["low", "high", "future"],
    ["low", "medium", "high", "future"],
    ["future"],
  ]);
  expect(rows.map(row => row.default_reasoning_level)).toEqual(["future", "high", "future"]);
});

test("Codex before 0.138 still removes unlisted custom efforts", () => {
  const row = { slug: "vendor/legacy", supported_reasoning_levels: [{ effort: "low" }, { effort: "future" }],
    default_reasoning_level: "future" };

  const supported = supportedCodexReasoningEffortsFromObservedCatalog(customEffortObserved(), "0.137.0");
  const clamp = clampCatalogModelsToObservedCodexSupport([row], supported);

  expect(clamp.removedEfforts).toEqual(["future"]);
  expect(row.supported_reasoning_levels.map(level => level.effort)).toEqual(["low"]);
  expect(row.default_reasoning_level).toBe("low");
});

test("Persistent stays gated below Codex 0.177 even though custom efforts are accepted", () => {
  const row = { slug: "gpt-6.3-astra", supported_reasoning_levels: [{ effort: "medium" }, { effort: "persistent" }],
    default_reasoning_level: "persistent" };

  const supported = supportedCodexReasoningEffortsFromObservedCatalog(
    { models: [{ slug: "gpt-6.2-sol", supported_reasoning_levels: [{ effort: "medium" }] }] },
    "0.176.0",
  );
  clampCatalogModelsToObservedCodexSupport([row], supported);

  expect(row.supported_reasoning_levels.map(level => level.effort)).toEqual(["medium"]);
  expect(row.default_reasoning_level).toBe("medium");
});

test("client compatibility accepts custom efforts only on Codex 0.138+", () => {
  const catalog = JSON.stringify({ models: [{ slug: "vendor/custom", supported_reasoning_levels: [{ effort: "future" }] }] });
  expect(assessClientCatalogCompatibility(catalog, {
    supportedEfforts: () => supportedCodexReasoningEffortsFromObservedCatalog(customEffortObserved(), "0.179.0"),
  }).kind).toBe("compatible");
  expect(assessClientCatalogCompatibility(catalog, {
    supportedEfforts: () => supportedCodexReasoningEffortsFromObservedCatalog(customEffortObserved(), "0.137.0"),
  })).toMatchObject({ kind: "incompatible", unsupportedEfforts: ["future"] });
});
