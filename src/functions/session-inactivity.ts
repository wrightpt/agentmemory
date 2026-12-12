import type { Session } from "../types.js";

export function sessionLastActivity(session: Session): string | null {
  const values = [session.startedAt, session.updatedAt, session.contextUpdatedAt].filter(value => value !== undefined);
  if (!values.length || values.some(value => typeof value !== "string" || !Number.isFinite(Date.parse(value)))) return null;
  return new Date(Math.max(...values.map(value => Date.parse(value!)))).toISOString();
}

export function isInactiveSession(session: Session, now: number): boolean {
  const lastActivity = sessionLastActivity(session);
  return session.status === "active" && lastActivity !== null && now - Date.parse(lastActivity) > 24 * 60 * 60 * 1000;
}
