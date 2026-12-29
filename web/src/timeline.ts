/** Pure functions that shape a flat, newest-first event list into the timeline view. */
import type { Accounts, Action, TrailEvent } from "./types";

export const READ_COLLAPSE_MIN = 3;

export type Row =
  | { kind: "event"; id: string; event: TrailEvent; times?: number }
  | { kind: "reads"; id: string; events: TrailEvent[] };

export interface SessionBlock {
  id: string;
  key: string;
  portal: boolean;
  accountId?: string;
  permissionSet?: string;
  startedAt?: string;
  rows: Row[];
  count: number;
  /** TL;DR counts per action, plus failed calls. */
  summary: Partial<Record<Action, number>> & { failed?: number };
}

export interface DayBlock {
  day: string;
  sessions: SessionBlock[];
}

/** Session identity: role session for account activity, or the Identity Center portal. */
export function sessionOf(e: TrailEvent): { key: string; portal: boolean; startedAt?: string } {
  if (e.sessionKey) {
    const parts = e.sessionKey.split(":");
    const started = parts.length > 2 ? parts.slice(2).join(":") : undefined;
    return { key: e.sessionKey, portal: false, startedAt: started };
  }
  if (e.eventSource === "sts.amazonaws.com" && e.eventName === "AssumeRoleWithSAML") {
    return { key: `saml:${e.accountId}:${e.permissionSet}`, portal: false };
  }
  return { key: `portal:${e.recipientAccountId ?? e.accountId ?? ""}`, portal: true };
}

/** Audit action of an event; older API responses without `action` fall back to readOnly. */
export function actionOf(e: TrailEvent): Action {
  if (e.action) return e.action;
  if (e.category === "signin") return "signin";
  return e.readOnly ? "read" : "change";
}

/** Same sign-in step repeated back to back (e.g. CLI credential refreshes). */
function sameSignin(a: TrailEvent, b: TrailEvent): boolean {
  return (
    actionOf(a) === "signin" &&
    actionOf(b) === "signin" &&
    a.eventSource === b.eventSource &&
    a.eventName === b.eventName &&
    a.targetAccountId === b.targetAccountId &&
    a.permissionSet === b.permissionSet &&
    !a.errorCode &&
    !b.errorCode
  );
}

/** Merge back-to-back repeats of the same sign-in step into one row with a count. */
export function mergeRepeats(rows: Row[]): Row[] {
  const out: Row[] = [];
  for (const r of rows) {
    const prev = out[out.length - 1];
    if (r.kind === "event" && prev?.kind === "event" && sameSignin(prev.event, r.event)) {
      prev.times = (prev.times ?? 1) + 1;
    } else out.push(r.kind === "event" ? { ...r } : r);
  }
  return out;
}

/** Collapse runs of consecutive read-only calls into a single expandable row. */
export function collapseReads(events: TrailEvent[], min = READ_COLLAPSE_MIN): Row[] {
  const rows: Row[] = [];
  let run: TrailEvent[] = [];
  const flush = () => {
    if (run.length >= min) rows.push({ kind: "reads", id: `reads-${run[0].eventId}`, events: run });
    else run.forEach((event) => rows.push({ kind: "event", id: event.eventId, event }));
    run = [];
  };
  for (const e of events) {
    if (actionOf(e) === "read") run.push(e);
    else {
      flush();
      rows.push({ kind: "event", id: e.eventId, event: e });
    }
  }
  flush();
  return rows;
}

/** Group newest-first events by UTC day, then by consecutive session. */
export function buildTimeline(events: TrailEvent[], collapse = true): DayBlock[] {
  const days: DayBlock[] = [];
  for (const e of events) {
    const day = e.eventTime.slice(0, 10);
    let block = days[days.length - 1];
    if (!block || block.day !== day) {
      block = { day, sessions: [] };
      days.push(block);
    }
    const s = sessionOf(e);
    let session = block.sessions[block.sessions.length - 1] as (SessionBlock & { _events?: TrailEvent[] }) | undefined;
    if (!session || session.key !== s.key) {
      session = {
        id: `${day}-${s.key}-${e.eventId}`,
        key: s.key,
        portal: s.portal,
        accountId: s.portal ? e.recipientAccountId ?? e.accountId : e.accountId,
        permissionSet: s.portal ? undefined : e.permissionSet,
        startedAt: s.startedAt,
        rows: [],
        count: 0,
        summary: {},
        _events: [],
      };
      block.sessions.push(session);
    }
    session._events!.push(e);
    session.count++;
    const a = actionOf(e);
    session.summary[a] = (session.summary[a] ?? 0) + 1;
    if (e.errorCode) session.summary.failed = (session.summary.failed ?? 0) + 1;
  }
  for (const d of days) {
    for (const s of d.sessions as (SessionBlock & { _events?: TrailEvent[] })[]) {
      const evs = s._events ?? [];
      s.rows = mergeRepeats(
        collapse ? collapseReads(evs) : evs.map((event) => ({ kind: "event", id: event.eventId, event })),
      );
      delete s._events;
    }
  }
  return days;
}

export function accountLabel(id: string | undefined, accounts: Accounts): string {
  if (!id) return "unknown account";
  const name = accounts[id];
  return name ? `${name} (${id})` : id;
}

const SUMMARIES: Record<string, (e: TrailEvent, a: Accounts) => string> = {
  "signin.amazonaws.com:UserAuthentication": () => "Authenticated to Identity Center",
  "signin.amazonaws.com:CredentialChallenge": () => "Identity Center credential challenge",
  "signin.amazonaws.com:CredentialVerification": () => "Identity Center credential verification",
  "signin.amazonaws.com:ConsoleLogin": (e, a) => `Signed in to the console of ${accountLabel(e.accountId, a)}`,
  "signin.amazonaws.com:GetSigninToken": () => "Console sign-in token issued",
  "sso.amazonaws.com:Authenticate": () => "Signed in to the access portal",
  "sso.amazonaws.com:Federate": (e, a) =>
    `Opened ${accountLabel(e.targetAccountId, a)} as ${e.permissionSet ?? "?"} from the access portal`,
  "sso.amazonaws.com:GetRoleCredentials": (e, a) =>
    `Got CLI/SDK credentials for ${accountLabel(e.targetAccountId, a)} as ${e.permissionSet ?? "?"}`,
  "sso.amazonaws.com:CreateToken": () => "Started a CLI/SDK session (aws sso login)",
  "sts.amazonaws.com:AssumeRoleWithSAML": (e, a) =>
    `Assumed ${e.permissionSet ?? "permission set"} in ${accountLabel(e.accountId, a)}`,
};

export function serviceName(e: TrailEvent): string {
  return e.eventSource.replace(/\.amazonaws\.com$/, "");
}

export function summarize(e: TrailEvent, accounts: Accounts): string {
  const f = SUMMARIES[`${e.eventSource}:${e.eventName}`];
  return f ? f(e, accounts) : `${serviceName(e)}:${e.eventName}`;
}

export function timeOf(iso: string): string {
  return iso.slice(11, 19);
}

export const ACTION_LABELS: Record<Action, string> = {
  signin: "Sign-in",
  create: "Create",
  change: "Change",
  delete: "Delete",
  read: "Read",
};

export const ACTION_ICONS: Record<Action, string> = {
  signin: "→",
  create: "+",
  change: "✎",
  delete: "✕",
  read: "◦",
};

/** Actions in TL;DR order; "read" only appears when browsing is shown. */
export const ACTION_ORDER: Action[] = ["delete", "create", "change", "signin", "read"];

const SUMMARY_WORDS: Record<Action, string> = {
  delete: "deleted",
  create: "created",
  change: "changed",
  signin: "sign-in",
  read: "read",
};

/** e.g. "3 deleted · 2 created · 1 changed · 1 failed"; empty when nothing but browsing. */
export function sessionTldr(s: SessionBlock): string {
  const parts = ACTION_ORDER.filter((a) => a !== "signin" && a !== "read" && s.summary[a]).map(
    (a) => `${s.summary[a]} ${SUMMARY_WORDS[a]}`,
  );
  if (s.summary.failed) parts.push(`${s.summary.failed} failed`);
  return parts.join(" · ");
}

export const CATEGORY_LABELS: Record<TrailEvent["category"], string> = {
  signin: "Sign-in",
  write: "Change",
  read: "Read",
  data: "Data access",
  error: "Error",
};

export const CATEGORY_ICONS: Record<TrailEvent["category"], string> = {
  signin: "→",
  write: "✎",
  read: "◦",
  data: "▤",
  error: "!",
};
