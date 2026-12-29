import { describe, expect, it } from "vitest";
import { ev } from "./test/helpers";
import { accountLabel, actionOf, buildTimeline, collapseReads, sessionOf, sessionTldr, summarize } from "./timeline";

describe("collapseReads", () => {
  it("collapses runs of 3+ read-only calls and keeps writes", () => {
    const evs = [
      ev({ category: "read" }),
      ev({ category: "read" }),
      ev({ category: "read" }),
      ev({ category: "write", eventName: "RebootDBInstance", readOnly: false }),
      ev({ category: "read" }),
      ev({ category: "read" }),
    ];
    const rows = collapseReads(evs);
    expect(rows.map((r) => r.kind)).toEqual(["reads", "event", "event", "event"]);
    expect(rows[0].kind === "reads" && rows[0].events).toHaveLength(3);
  });

  it("collapses failed reads as browsing but keeps failed changes", () => {
    const failedRead = () => ev({ category: "error", errorCode: "AccessDenied", action: "read" });
    expect(collapseReads([failedRead(), failedRead(), failedRead()])[0].kind).toBe("reads");
    const failedDelete = () => ev({ category: "error", errorCode: "AccessDenied", action: "delete", readOnly: false });
    expect(collapseReads([failedDelete(), failedDelete(), failedDelete()]).every((r) => r.kind === "event")).toBe(true);
  });
});

describe("buildTimeline", () => {
  it("groups by day then consecutive session", () => {
    const evs = [
      ev({ eventTime: "2026-11-03T10:00:00Z", category: "write" }),
      ev({ eventTime: "2026-11-02T12:00:00Z", category: "write" }),
      ev({
        eventTime: "2026-11-02T11:00:00Z",
        category: "signin",
        eventSource: "sso.amazonaws.com",
        eventName: "Federate",
        sessionKey: undefined,
        accountId: "111111111111",
        recipientAccountId: undefined,
        targetAccountId: "222222222222",
      }),
      ev({ eventTime: "2026-11-02T10:00:00Z", sessionKey: "333333333333:Dev:2026-11-02T09:00:00Z", accountId: "333333333333", permissionSet: "Dev" }),
    ];
    const days = buildTimeline(evs);
    expect(days.map((d) => d.day)).toEqual(["2026-11-03", "2026-11-02"]);
    const s = days[1].sessions;
    expect(s.map((x) => [x.portal, x.accountId, x.permissionSet])).toEqual([
      [false, "222222222222", "Prod-Admin"],
      [true, "111111111111", undefined],
      [false, "333333333333", "Dev"],
    ]);
    expect(s[0].startedAt).toBe("2026-11-02T08:59:00Z");
    expect(s.reduce((n, x) => n + x.count, 0)).toBe(3);
  });

  it("can disable collapsing", () => {
    const evs = [ev({}), ev({}), ev({})];
    expect(buildTimeline(evs, false)[0].sessions[0].rows.every((r) => r.kind === "event")).toBe(true);
    expect(buildTimeline(evs, true)[0].sessions[0].rows[0].kind).toBe("reads");
  });
});

describe("audit actions", () => {
  it("uses the API action and falls back to readOnly", () => {
    expect(actionOf(ev({ action: "delete" }))).toBe("delete");
    expect(actionOf(ev({ readOnly: true }))).toBe("read");
    expect(actionOf(ev({ readOnly: false, category: "write" }))).toBe("change");
    expect(actionOf(ev({ category: "signin" }))).toBe("signin");
  });

  it("summarizes a session as a TL;DR", () => {
    const [s] = buildTimeline([
      ev({ action: "delete", readOnly: false }),
      ev({ action: "delete", readOnly: false, errorCode: "AccessDenied" }),
      ev({ action: "create", readOnly: false }),
      ev({ action: "read" }),
    ])[0].sessions;
    expect(sessionTldr(s)).toBe("2 deleted · 1 created · 1 failed");
  });

  it("merges back-to-back repeats of the same sign-in step", () => {
    const cred = () =>
      ev({ action: "signin", category: "signin", eventSource: "sso.amazonaws.com", eventName: "GetRoleCredentials", sessionKey: undefined, targetAccountId: "2" });
    const rows = buildTimeline([cred(), cred(), cred()])[0].sessions[0].rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].kind === "event" && rows[0].times).toBe(3);
  });
});

describe("labels", () => {
  it("summarizes portal federation with account names", () => {
    const e = ev({ eventSource: "sso.amazonaws.com", eventName: "Federate", targetAccountId: "222222222222", category: "signin" });
    expect(summarize(e, { "222222222222": "Prod" })).toBe("Opened Prod (222222222222) as Prod-Admin from the access portal");
  });
  it("falls back to service:action", () => {
    expect(summarize(ev({ eventSource: "rds.amazonaws.com", eventName: "RebootDBInstance" }), {})).toBe("rds:RebootDBInstance");
  });
  it("account label", () => {
    expect(accountLabel("1", { "1": "A" })).toBe("A (1)");
    expect(accountLabel("2", {})).toBe("2");
    expect(accountLabel(undefined, {})).toBe("unknown account");
  });
  it("SAML exchange is its own session", () => {
    expect(sessionOf(ev({ sessionKey: undefined, eventSource: "sts.amazonaws.com", eventName: "AssumeRoleWithSAML" })).portal).toBe(false);
  });
});
