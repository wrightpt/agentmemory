import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    store,
    get: async <T>(scope: string, key: string): Promise<T | null> =>
      (store.get(scope)?.get(key) as T) ?? null,
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    update: async (scope: string, key: string, updates: Array<{ type?: string; path: string; value?: unknown }>) => {
      const m = store.get(scope);
      if (!m) return;
      const v = (m.get(key) as Record<string, unknown>) ?? {};
      for (const u of updates) {
        if (u.type === "remove") delete v[u.path];
        else v[u.path] = u.value;
      }
      m.set(key, v);
    },
    delete: async (scope: string, key: string) => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> => {
      const m = store.get(scope);
      return m ? (Array.from(m.values()) as T[]) : [];
    },
  };
}

function mockSdk() {
  const fns = new Map<string, Function>();
  return {
    fns,
    registerFunction: (
      idOrOpts: string | { id: string },
      fn: Function,
    ) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      fns.set(id, fn);
    },
    trigger: async (
      idOrInput: string | { function_id: string; payload: unknown; action?: unknown },
      data?: unknown,
    ) => {
      const id = typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload = typeof idOrInput === "string" ? data : idOrInput.payload;
      const fn = fns.get(id);
      if (fn) return fn(payload);
      return null;
    },
  };
}

describe("observe implicit session create (#638)", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("reactivates an abandoned session when observation traffic resumes", async () => {
    const { registerObserveFunction } = await import("../src/functions/observe.js");
    const sdk = mockSdk();
    const kv = mockKV();
    registerObserveFunction(sdk as never, kv as never);
    await kv.set("mem:sessions", "resumed", {
      id: "resumed", project: "test", cwd: "/test", status: "abandoned",
      startedAt: "2025-01-01T00:00:00Z", endedAt: "2025-01-02T00:00:00Z", observationCount: 2,
    });
    const result = await sdk.trigger("mem::observe", { sessionId: "resumed", project: "test", cwd: "/test", hookType: "prompt_submit", timestamp: new Date().toISOString(), data: { prompt: "Investigate the resumed observer state" } }) as { observationId: string };
    expect(result.observationId).toBeTruthy();
    const row = await kv.get<Record<string, unknown>>("mem:sessions", "resumed");
    expect(row).toMatchObject({ status: "active", observationCount: 3, updatedAt: expect.any(String) });
    expect(row).not.toHaveProperty("endedAt");
  });

  it("creates the session on first observe when project+cwd present and session record missing", async () => {
    const { registerObserveFunction } = await import("../src/functions/observe.js");
    const sdk = mockSdk();
    const kv = mockKV();
    registerObserveFunction(sdk as never, kv as never);

    const result = (await sdk.trigger("mem::observe", {
      sessionId: "ses_opencode_abc",
      project: "/home/user/myrepo",
      cwd: "/home/user/myrepo",
      canonicalRepoId: "owner/myrepo",
      repoRemote: "git@github.com:Owner/MyRepo.git",
      terminalSession: "shared-myrepo-codex",
      missionId: "mission-myrepo",
      missionTitle: "Ship myrepo",
      missionRole: "worker",
      parentSession: "shared-myrepo-lead",
      commitSha: "B".repeat(40),
      hookType: "prompt_submit",
      timestamp: new Date().toISOString(),
      data: { prompt: "ship the helm chart" },
    })) as { observationId: string };

    expect(result.observationId).toBeTruthy();

    const sessionScope = kv.store.get("mem:sessions");
    expect(sessionScope).toBeTruthy();
    const session = sessionScope!.get("ses_opencode_abc") as Record<string, unknown>;
    expect(session).toBeTruthy();
    expect(session.id).toBe("ses_opencode_abc");
    expect(session.project).toBe("/home/user/myrepo");
    expect(session.cwd).toBe("/home/user/myrepo");
    expect(session.status).toBe("active");
    expect(session.observationCount).toBe(1);
    expect(session.firstPrompt).toBe("ship the helm chart");
    expect(session.canonicalRepoId).toBe("owner/myrepo");
    expect(session.repoRemote).toBe("ssh://github.com/owner/myrepo");
    expect(session.terminalSession).toBe("shared-myrepo-codex");
    expect(session.missionId).toBe("mission-myrepo");
    expect(session.missionTitle).toBe("Ship myrepo");
    expect(session.missionRole).toBe("worker");
    expect(session.parentSession).toBe("shared-myrepo-lead");
    expect(session.commitSha).toBe("b".repeat(40));

    const observation = kv.store
      .get("mem:obs:ses_opencode_abc")!
      .get(result.observationId) as Record<string, unknown>;
    expect(observation.attribution).toMatchObject({
      project: "/home/user/myrepo",
      canonicalRepoId: "owner/myrepo",
      repoRemote: "ssh://github.com/owner/myrepo",
      terminalSession: "shared-myrepo-codex",
      missionId: "mission-myrepo",
      commitSha: "b".repeat(40),
    });
  });

  it("does not implicit-create when project+cwd missing (test-payload back-compat)", async () => {
    const { registerObserveFunction } = await import("../src/functions/observe.js");
    const sdk = mockSdk();
    const kv = mockKV();
    registerObserveFunction(sdk as never, kv as never);

    await sdk.trigger("mem::observe", {
      sessionId: "ses_no_project",
      hookType: "post_tool_use",
      timestamp: new Date().toISOString(),
      data: { tool_name: "Read", tool_input: { file_path: "x.ts" } },
    });

    const sessionScope = kv.store.get("mem:sessions");
    // Either no scope at all, or no entry for this session
    expect(sessionScope?.get("ses_no_project")).toBeUndefined();
  });

  it("refreshes canonical context without replacing existing session history", async () => {
    const { registerObserveFunction } = await import("../src/functions/observe.js");
    const sdk = mockSdk();
    const kv = mockKV();
    registerObserveFunction(sdk as never, kv as never);

    await kv.set("mem:sessions", "ses_existing", {
      id: "ses_existing",
      project: "/orig/project",
      cwd: "/orig/cwd",
      startedAt: "2026-01-01T00:00:00Z",
      status: "active",
      observationCount: 7,
      firstPrompt: "original first prompt",
    });

    await sdk.trigger("mem::observe", {
      sessionId: "ses_existing",
      project: "/different/project",
      cwd: "/different/cwd",
      repoRoot: "/different/project",
      scopeType: "repo",
      worktree: "/different/worktree",
      branch: "feature/context",
      taskSlug: "context-refresh",
      projectAliases: ["myrepo-legacy"],
      canonicalRepoId: "owner/myrepo",
      repoRemote: "https://github.com/Owner/MyRepo.git",
      terminalSession: "shared-myrepo-codex",
      missionId: "mission-myrepo",
      missionTitle: "Refresh context",
      missionRole: "worker",
      parentSession: "shared-myrepo-lead",
      commitSha: "C".repeat(40),
      hookType: "post_tool_use",
      timestamp: new Date().toISOString(),
      data: { tool_name: "Read" },
    });

    const session = kv.store.get("mem:sessions")!.get("ses_existing") as Record<string, unknown>;
    expect(session.project).toBe("/different/project");
    expect(session.cwd).toBe("/different/cwd");
    expect(session.repoRoot).toBe("/different/project");
    expect(session.worktree).toBe("/different/worktree");
    expect(session.branch).toBe("feature/context");
    expect(session.taskSlug).toBe("context-refresh");
    expect(session.projectAliases).toEqual(["/orig/project", "myrepo-legacy"]);
    expect(session.canonicalRepoId).toBe("owner/myrepo");
    expect(session.repoRemote).toBe("https://github.com/owner/myrepo");
    expect(session.terminalSession).toBe("shared-myrepo-codex");
    expect(session.missionId).toBe("mission-myrepo");
    expect(session.missionTitle).toBe("Refresh context");
    expect(session.missionRole).toBe("worker");
    expect(session.parentSession).toBe("shared-myrepo-lead");
    expect(session.commitSha).toBe("c".repeat(40));
    expect(session.firstPrompt).toBe("original first prompt");
    // Counter bumped, updatedAt refreshed
    expect(session.observationCount).toBe(8);
    expect(session.updatedAt).toBeTruthy();
  });
});
