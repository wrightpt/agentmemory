import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "dotenv";

export function selectInactiveSessions(rows, liveSessions, now = Date.now()) {
  const liveNames = new Set(liveSessions.map(row => row.name));
  const liveDirectories = new Set(liveSessions.map(row => row.cwd).filter(Boolean));
  return rows.filter(row => {
    const times = [row.startedAt, row.updatedAt, row.contextUpdatedAt].filter(value => value !== undefined).map(Date.parse);
    return typeof row.id === "string" && row.id.length > 0 && row.status === "active" && times.length > 0
      && times.every(Number.isFinite) && now - Math.max(...times) > 86400000
      && !liveNames.has(row.id) && !liveNames.has(row.terminalSession)
      && (row.terminalSession || !liveDirectories.has(row.cwd));
  });
}

async function main() {
  const apply = process.argv.includes("--apply");
  const receiptIndex = process.argv.indexOf("--receipt");
  const receiptPath = receiptIndex >= 0 ? process.argv[receiptIndex + 1] : undefined;
  if (apply && (!receiptPath || receiptPath.startsWith("--"))) throw new Error("--apply requires --receipt PATH (new private file)");
  const env = parse(readFileSync(resolve(homedir(), ".agentmemory/.env")));
  const secret = process.env.AGENTMEMORY_SECRET || env.AGENTMEMORY_SECRET;
  const headers = { "Content-Type": "application/json", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) };
  const request = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:3111/agentmemory/${path}`, { headers, signal: AbortSignal.timeout(30000), ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
    if (!response.ok) throw new Error(`AgentMemory HTTP ${response.status}`);
    return response.json();
  };
  const live = async () => {
    const response = await fetch("http://127.0.0.1:7681/api/agent/sessions", { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`Workstation Shell HTTP ${response.status}`);
    const { sessions } = await response.json();
    if (!Array.isArray(sessions) || sessions.some(row => typeof row.name !== "string")) throw new Error("Invalid live session inventory");
    const tmux = execFileSync("tmux", ["list-panes", "-a", "-F", "#{session_name}\t#{pane_current_path}"], { encoding: "utf8", timeout: 10000 }).trim().split("\n").filter(Boolean).map(line => { const [name, cwd] = line.split("\t"); return { name, cwd }; });
    return [...sessions.map(({ name, cwd }) => ({ name, cwd })), ...tmux];
  };
  const rows = [];
  let cursor;
  do {
    const params = new URLSearchParams({ limit: "500", status: "active", format: "full", includePrompt: "false" });
    if (cursor) params.set("cursor", cursor);
    const page = await request(`sessions?${params}`);
    if (!Array.isArray(page.sessions) || !page.pagination) throw new Error("Invalid AgentMemory session page");
    rows.push(...page.sessions);
    cursor = page.pagination.nextCursor;
  } while (cursor);
  const candidates = selectInactiveSessions(rows, await live());
  const receipt = { createdAt: new Date().toISOString(), mode: apply ? "apply" : "preview", active: rows.length, candidates, batches: [] };
  if (receiptPath) writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), { mode: 0o600, flag: "wx" });
  for (let offset = 0; offset < candidates.length; offset += 100) {
    const batch = selectInactiveSessions(candidates.slice(offset, offset + 100), await live());
    const result = await request("diagnostics/heal", { categories: ["sessions"], sessionIds: batch.map(row => row.id), dryRun: !apply });
    if (result.success !== true || result.fixed + result.skipped !== batch.length) throw new Error("Session cleanup response is incomplete or unsupported; inspect receipt before retrying");
    receipt.batches.push({ sessionIds: batch.map(row => row.id), result });
    if (receiptPath) writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), { mode: 0o600 });
  }
  console.log(JSON.stringify({ mode: receipt.mode, active: rows.length, candidates: candidates.length, fixed: receipt.batches.reduce((n, batch) => n + batch.result.fixed, 0), skipped: receipt.batches.reduce((n, batch) => n + batch.result.skipped, 0), receipt: receiptPath ?? null }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
