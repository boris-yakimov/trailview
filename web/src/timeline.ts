/** Pure functions that shape a flat, newest-first event list into the timeline view. */
import type { Accounts, TrailEvent } from "./types";

export const READ_COLLAPSE_MIN = 3;

export type Row =
  | { kind: "event"; id: string; event: TrailEvent }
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
    if (e.category === "read") run.push(e);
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
        _events: [],
      };
      block.sessions.push(session);
    }
    session._events!.push(e);
    session.count++;
  }
  for (const d of days) {
    for (const s of d.sessions as (SessionBlock & { _events?: TrailEvent[] })[]) {
      const evs = s._events ?? [];
      s.rows = collapse ? collapseReads(evs) : evs.map((event) => ({ kind: "event", id: event.eventId, event }));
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
