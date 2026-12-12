# Bounded diagnostics and inactive session records

`memory_diagnose` retains `success`, `checks`, and the original summary counts.
It now returns the summary first, including complete category/family counts,
`totalChecks`, `truncated`, and family `oldestAt`/`newestAt` (null when a check
has no timestamp). Session timestamps describe last recorded activity.

Optional controls on MCP and `POST /agentmemory/diagnostics`:

- `limit`: 1–500, default 50. A 14 KiB serialized MCP-envelope budget can return
  fewer rows, leaving room below both 16 KiB and the transport's 32 KiB cap.
- `offset`: default 0. Continue with `pagination.nextOffset` using the same
  categories. Rows sort by severity, category, and name. Pages are live reads,
  so restart at zero if the underlying state changes while inspecting it.
- `summaryOnly`: boolean, default false. Counts always cover all checks.

Existing check fields remain present. A single oversized row has its name and
message shortened and `fieldsTruncated: true`; pagination still advances.
The REST API accepts categories as an array; MCP accepts a comma-separated string.

## Why session warnings accumulated

Session start/implicit observation creates an active record. Session end marks
it completed, but a missed end hook leaves it active indefinitely. The workstation
lease-expiry timer calls `mem::lease-cleanup`, which only expires action leases.
Its separate daily cleanup excludes sessions; the session-hygiene helper only
repairs attribution. There was no automatic session TTL transition. Diagnostics
also used `startedAt`, falsely warning on long-running sessions with recent work.

Warnings and cleanup now use the latest valid `startedAt`, `updatedAt`, and
`contextUpdatedAt`. Invalid timestamps, future activity, and already completed
or abandoned records are retained. No periodic reaper is enabled by this change.

## Preview and apply

From this repository, against the deployed revision:

```sh
node scripts/reap-stale-sessions.mjs
node scripts/reap-stale-sessions.mjs --apply --receipt /absolute/private/path/session-reap.json
```

The script requires successful live broker and tmux inventories before each
batch. It excludes live terminal names and, conservatively, unmapped sessions
whose directory matches a live pane. It only reads broker/tmux state. Apply
creates a new mode-0600 receipt with the candidate records before the first write.
It never deletes observations, session rows, or terminal/broker sessions.

The underlying command is `POST /agentmemory/diagnostics/heal` with
`{"categories":["sessions"],"sessionIds":["exact-inactive-id"],"dryRun":true}`;
use `false` only after verifying those IDs are inactive. Session healing requires
both an explicit sessions category and at most 100 explicit IDs. Default heal
does not change sessions. The engine re-reads each record under the observation
lock, marks only records inactive for more than 24 hours as abandoned, and audits
the transition. Observations arriving after cleanup reactivate abandoned rows
and clear their inferred end time. Completed records retain their status.

If a request fails midway, keep the receipt and re-read the affected IDs before
retrying; a response failure does not prove that no status transition occurred.
