import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerDiagnosticsFunction } from "../src/functions/diagnostics.js";
import { diagnosticReport } from "../src/functions/diagnostic-report.js";
import { registerMcpEndpoints } from "../src/mcp/server.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import { KV } from "../src/state/schema.js";
import type { DiagnosticCheck, Session } from "../src/types.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

function session(id: string, overrides: Partial<Session> = {}): Session {
  return { id, project: "test", cwd: "/test", status: "active", startedAt: "2025-01-01T00:00:00.000Z", observationCount: 2, ...overrides };
}

describe("bounded diagnostics and explicit inactive-session cleanup", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV> & { update: ReturnType<typeof vi.fn> };
  beforeEach(() => {
    sdk = mockSdk();
    const base = mockKV();
    kv = { ...base, update: vi.fn(async (scope, key, ops) => {
      const row = await base.get<Record<string, unknown>>(scope, key);
      if (!row) throw new Error("missing row");
      for (const op of ops) row[op.path] = op.value;
      return base.set(scope, key, row);
    }) };
    registerDiagnosticsFunction(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never);
    registerMcpEndpoints(sdk as never, kv as never);
  });

  it("keeps the actual default MCP envelope under 16 KiB with 250 stale sessions and complete counts", async () => {
    for (let i = 0; i < 250; i++) await kv.set(KV.sessions, `session-${i}`, session(`session-${i}`));
    const response = await sdk.trigger("mcp::tools::call", { headers: {}, body: { name: "memory_diagnose", arguments: {} } }) as any;
    expect(response.status_code).toBe(200);
    expect(Buffer.byteLength(JSON.stringify(response.body))).toBeLessThan(16 * 1024);
    const report = JSON.parse(response.body.content[0].text);
    expect(report.summary).toMatchObject({ warn: 250, fail: 0, totalChecks: 264, truncated: true });
    expect(report.summary.categories.sessions.families["abandoned-session"]).toMatchObject({ warn: 250, totalChecks: 250, oldestAt: "2025-01-01T00:00:00.000Z", newestAt: "2025-01-01T00:00:00.000Z" });
    expect(report.checks.length).toBeGreaterThan(0);
    expect(report.checks[0]).toMatchObject({ name: expect.stringContaining("abandoned-session:"), category: "sessions", status: "warn", message: expect.any(String), fixable: false });
  });

  it("puts the summary first after the engine reorders object keys", async () => {
    const trigger = sdk.trigger.bind(sdk);
    sdk.trigger = async (input, data) => {
      const result = await trigger(input, data);
      const id = typeof input === "string" ? input : input.function_id;
      return id === "mem::diagnose" ? Object.fromEntries(Object.entries(result as object).sort(([a], [b]) => a.localeCompare(b))) : result;
    };
    const response = await sdk.trigger("mcp::tools::call", { headers: {}, body: { name: "memory_diagnose", arguments: { categories: "sessions" } } }) as any;
    expect(Object.keys(JSON.parse(response.body.content[0].text))[0]).toBe("summary");
  });

  it("pages every unchanged row exactly once, including with a higher requested limit", async () => {
    for (let i = 0; i < 230; i++) await kv.set(KV.sessions, `s-${i}`, session(`s-${i}`));
    const names: string[] = [];
    let offset: number | null = 0;
    do {
      const response = await sdk.trigger("api::diagnose", { headers: {}, body: { categories: ["sessions"], limit: 500, offset } }) as any;
      const report = response.body;
      expect(report.summary.totalChecks).toBe(230);
      names.push(...report.checks.map((check: DiagnosticCheck) => check.name));
      expect(report.pagination.nextOffset === null || report.pagination.nextOffset > offset!).toBe(true);
      offset = report.pagination.nextOffset;
    } while (offset !== null);
    expect(names).toHaveLength(230);
    expect(new Set(names).size).toBe(230);
  });

  it("returns summary-only counts and timestamps across all rows and handles empty/out-of-range pages", async () => {
    await kv.set(KV.sessions, "a", session("a"));
    await kv.set(KV.sessions, "b", session("b", { updatedAt: "2025-02-01T00:00:00.000Z" }));
    const response = await sdk.trigger("mcp::tools::call", { headers: {}, body: { name: "memory_diagnose", arguments: { categories: "sessions", summaryOnly: true } } }) as any;
    const report = JSON.parse(response.body.content[0].text);
    expect(report.checks).toEqual([]);
    expect(report.summary.categories.sessions.families["abandoned-session"]).toMatchObject({ totalChecks: 2, oldestAt: "2025-01-01T00:00:00.000Z", newestAt: "2025-02-01T00:00:00.000Z" });
    expect(diagnosticReport([], {}).summary).toMatchObject({ totalChecks: 0, truncated: false });
    expect(diagnosticReport([], { offset: 100 }).pagination.nextOffset).toBeNull();
  });

  it.each([{ limit: 0 }, { limit: 501 }, { limit: 1.5 }, { limit: "5" }, { offset: -1 }, { summaryOnly: "true" }])("rejects invalid controls at both boundaries: %j", async options => {
    const rest = await sdk.trigger("api::diagnose", { headers: {}, body: { categories: ["sessions"], ...options } }) as any;
    const mcp = await sdk.trigger("mcp::tools::call", { headers: {}, body: { name: "memory_diagnose", arguments: { categories: "sessions", ...options } } }) as any;
    expect(rest.status_code).toBe(400);
    expect(mcp.status_code).toBe(400);
  });

  it("bounds multibyte and escaped oversized fields without losing pagination progress", () => {
    const checks: DiagnosticCheck[] = Array.from({ length: 230 }, (_, i) => ({ name: `active-no-lease:${i}`, category: "actions", status: "warn", message: '🧠\\"'.repeat(10000), fixable: false }));
    const report = diagnosticReport(checks, {});
    expect(Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(report, null, 2) }] }))).toBeLessThan(16 * 1024);
    expect(report.checks[0].fieldsTruncated).toBe(true);
    expect(report.pagination.nextOffset).toBe(1);
  });

  it("uses latest activity, preserves recent, completed, future and malformed rows, and requires explicit IDs", async () => {
    const recent = new Date().toISOString();
    const rows = [session("old"), session("recent", { updatedAt: recent }), session("context", { contextUpdatedAt: recent }), session("done", { status: "completed" }), session("invalid", { updatedAt: "broken" }), session("future", { updatedAt: "2099-01-01T00:00:00Z" })];
    for (const row of rows) await kv.set(KV.sessions, row.id, row);
    const report = await sdk.trigger("mem::diagnose", { categories: ["sessions"] }) as any;
    expect(report.summary.warn).toBe(1);
    await sdk.trigger("mem::heal", { categories: ["sessions"] });
    expect(kv.update).not.toHaveBeenCalled();
    const payload = { categories: ["sessions"], sessionIds: rows.map(row => row.id) };
    const dry = await sdk.trigger("api::heal", { headers: {}, body: { ...payload, dryRun: true } }) as any;
    expect(dry.body.fixed).toBe(1);
    expect(kv.update).not.toHaveBeenCalled();
    const observation = { id: "observation", sessionId: "old", content: "retained" };
    await kv.set("observations:old", observation.id, observation);
    const applied = await sdk.trigger("api::heal", { headers: {}, body: payload }) as any;
    expect(applied.body.fixed).toBe(1);
    expect(await kv.get(KV.sessions, "old")).toMatchObject({ status: "abandoned", observationCount: 2, endedAt: expect.any(String) });
    expect(await kv.get("observations:old", observation.id)).toEqual(observation);
    expect((await kv.list(KV.sessions))).toHaveLength(rows.length);
    expect((await sdk.trigger("mem::heal", payload) as any).fixed).toBe(0);
  });

  it("rechecks activity after waiting for an in-flight observation lock", async () => {
    await kv.set(KV.sessions, "race", session("race"));
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const writer = withKeyedLock("obs:race", async () => { await wait; await kv.update(KV.sessions, "race", [{ path: "updatedAt", value: new Date().toISOString() }]); });
    const cleanup = sdk.trigger("mem::heal", { categories: ["sessions"], sessionIds: ["race"] });
    release();
    await writer;
    expect((await cleanup as any).fixed).toBe(0);
    expect(await kv.get(KV.sessions, "race")).toMatchObject({ status: "active" });
  });
});
