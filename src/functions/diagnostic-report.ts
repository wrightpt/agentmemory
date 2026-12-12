import type { DiagnosticCheck } from "../types.js";

export interface DiagnosticOptions {
  limit?: number;
  offset?: number;
  summaryOnly?: boolean;
}

export function diagnosticOptions(input: Record<string, unknown>): DiagnosticOptions {
  for (const [key, maximum] of [["limit", 500], ["offset", Number.MAX_SAFE_INTEGER]] as const) {
    const value = input[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < (key === "limit" ? 1 : 0) || value > maximum)) {
      throw new Error(`${key} must be an integer between ${key === "limit" ? 1 : 0} and ${maximum}`);
    }
  }
  if (input.summaryOnly !== undefined && typeof input.summaryOnly !== "boolean") {
    throw new Error("summaryOnly must be a boolean");
  }
  return {
    limit: input.limit as number | undefined,
    offset: input.offset as number | undefined,
    summaryOnly: input.summaryOnly as boolean | undefined,
  };
}

function counts() {
  return { pass: 0, warn: 0, fail: 0, fixable: 0, totalChecks: 0 };
}

function count(target: ReturnType<typeof counts>, check: DiagnosticCheck) {
  target[check.status]++;
  target.totalChecks++;
  if (check.fixable) target.fixable++;
}

export function diagnosticReport(allChecks: DiagnosticCheck[], options: DiagnosticOptions) {
  const { limit = 50, offset = 0, summaryOnly = false } = diagnosticOptions({ ...options });
  const categories: Record<string, ReturnType<typeof counts> & {
    families: Record<string, ReturnType<typeof counts> & { oldestAt: string | null; newestAt: string | null }>;
  }> = {};
  const summary = { ...counts(), truncated: false, categories };
  for (const check of allChecks) {
    count(summary, check);
    const category = categories[check.category] ??= { ...counts(), families: {} };
    count(category, check);
    const family = category.families[check.name.split(":", 1)[0]] ??= { ...counts(), oldestAt: null, newestAt: null };
    count(family, check);
    if (check.timestamp && Number.isFinite(Date.parse(check.timestamp))) {
      const timestamp = new Date(check.timestamp).toISOString();
      if (!family.oldestAt || timestamp < family.oldestAt) family.oldestAt = timestamp;
      if (!family.newestAt || timestamp > family.newestAt) family.newestAt = timestamp;
    }
  }

  const severity = { fail: 0, warn: 1, pass: 2 };
  const ordered = [...allChecks].sort((a, b) => severity[a.status] - severity[b.status] || a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
  const checks: DiagnosticCheck[] = [];
  const pagination = { offset, limit, returned: 0, nextOffset: null as number | null };
  const report = { success: true, summary, checks, pagination };
  const bytes = () => Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(report, null, 2) }] }), "utf8");
  let shortened = false;
  if (!summaryOnly) {
    for (const check of ordered.slice(offset, offset + limit)) {
      checks.push(check);
      if (bytes() > 14 * 1024) {
        checks.pop();
        if (checks.length === 0) {
          checks.push({ ...check, name: check.name.slice(0, 256), message: check.message.slice(0, 512), fieldsTruncated: true });
          shortened = true;
        }
        break;
      }
    }
  }
  pagination.returned = checks.length;
  pagination.nextOffset = !summaryOnly && offset + checks.length < ordered.length ? offset + checks.length : null;
  summary.truncated = shortened || checks.length < ordered.length;
  return report;
}
