import { describe, expect, it } from "vitest";
// @ts-expect-error Operational CLI is JavaScript.
import { selectInactiveSessions } from "../scripts/reap-stale-sessions.mjs";

describe("session reaper selection", () => {
  it("preserves live names, mapped terminals and unmapped sessions in a live directory", () => {
    const old = { status: "active", startedAt: "2025-01-01T00:00:00Z", cwd: "/old" };
    const rows = [
      { ...old, id: "live" },
      { ...old, id: "provider", terminalSession: "live" },
      { ...old, id: "unmapped", cwd: "/current" },
      { ...old, id: "stale", terminalSession: "retired" },
      { ...old, id: "recent", contextUpdatedAt: "2026-12-12T11:00:00Z" },
      { ...old, id: "bad", updatedAt: "invalid" },
      { ...old, id: "done", status: "completed" },
    ];
    expect(selectInactiveSessions(rows, [{ name: "live", cwd: "/current" }], Date.parse("2026-12-12T12:00:00Z")).map((row: { id: string }) => row.id)).toEqual(["stale"]);
  });
});
