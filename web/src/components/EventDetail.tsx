import { useEffect, useRef, useState } from "react";
import { useApi } from "../api";
import { ACTION_LABELS, accountLabel, actionOf, summarize } from "../timeline";
import type { Accounts, TrailEvent } from "../types";

type Raw = { status: "loading" } | { status: "error"; message: string } | { status: "ok"; event: Record<string, unknown> };

export function EventDetail({ event, accounts, onClose }: { event: TrailEvent; accounts: Accounts; onClose: () => void }) {
  const api = useApi();
  // The parent keys this component by eventId, so state starts fresh for each event.
  const [raw, setRaw] = useState<Raw>(() =>
    event.rawKey ? { status: "loading" } : { status: "error", message: "no source log reference" },
  );
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // Focus management runs once per open: focus the close button, restore focus on close.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      opener?.focus?.();
    };
  }, []);

  useEffect(() => {
    if (!event.rawKey) return;
    let live = true;
    api
      .detail(event.rawKey, event.eventId)
      .then((ev) => live && setRaw({ status: "ok", event: ev }))
      .catch((e: Error) => live && setRaw({ status: "error", message: e.message }));
    return () => {
      live = false;
    };
  }, [api, event]);

  const facts: [string, string | undefined][] = [
    ["Time", event.eventTime],
    ["Type", `${ACTION_LABELS[actionOf(event)]}${event.errorCode ? " (failed)" : ""}`],
    ["Action", `${event.eventSource} : ${event.eventName}`],
    ["Account", accountLabel(event.accountId, accounts)],
    ["Target account", event.targetAccountId ? accountLabel(event.targetAccountId, accounts) : undefined],
    ["Permission set", event.permissionSet],
    ["Region", event.region],
    ["Source IP", event.sourceIp],
    ["User agent", event.userAgent],
    ["Error", event.errorCode ? `${event.errorCode}: ${event.errorMessage ?? ""}` : undefined],
    ["Resources", event.resources?.join("\n")],
  ];

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="detail-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header>
          <h2 id="detail-title">{summarize(event, accounts)}</h2>
          <button ref={closeRef} type="button" onClick={onClose} aria-label="Close details">
            ✕
          </button>
        </header>
        <dl>
          {facts
            .filter(([, v]) => v)
            .map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
        </dl>
        <h3>Raw CloudTrail event</h3>
        {raw.status === "loading" && <p role="status">Loading raw event…</p>}
        {raw.status === "error" && <p role="alert" className="error">Could not load raw event: {raw.message}</p>}
        {raw.status === "ok" && <pre tabIndex={0} aria-label="Raw event JSON">{JSON.stringify(raw.event, null, 2)}</pre>}
      </aside>
    </div>
  );
}
