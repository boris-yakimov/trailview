import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { type EventQuery, useApi } from "../api";
import { EventDetail } from "../components/EventDetail";
import { Filters } from "../components/Filters";
import { UserPicker } from "../components/UserPicker";
import {
  ACTION_ICONS,
  ACTION_LABELS,
  type Row,
  type SessionBlock,
  accountLabel,
  actionOf,
  buildTimeline,
  sessionTldr,
  summarize,
  timeOf,
} from "../timeline";
import type { Accounts, TrailEvent } from "../types";

const PAGE = 100;

/** Browsing (read-only calls) is hidden unless `browse=1` is in the URL. */
export function queryFromParams(p: URLSearchParams): EventQuery {
  const browse = p.get("browse") === "1";
  return {
    from: p.get("from") ?? undefined,
    to: p.get("to") ?? undefined,
    account: p.get("account") ?? undefined,
    category: p.get("category") ?? undefined,
    action: p.get("action") ?? undefined,
    readOnly: browse ? undefined : false,
    q: p.get("q") ?? undefined,
  };
}

type Load = { status: "idle" | "loading" | "error"; message?: string };

export function TimelinePage() {
  const { user = "" } = useParams();
  // Remount per user so events, cursor, and the open drawer reset on switch.
  return <Timeline key={user} user={user} />;
}

function Timeline({ user }: { user: string }) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const api = useApi();
  const [events, setEvents] = useState<TrailEvent[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [load, setLoad] = useState<Load>({ status: "idle" });
  const [accounts, setAccounts] = useState<Accounts>({});
  const [selected, setSelected] = useState<TrailEvent | null>(null);
  const reqId = useRef(0);
  const query = useMemo(() => queryFromParams(params), [params]);
  const collapse = params.get("expand") !== "1";

  useEffect(() => {
    api.accounts().then(setAccounts).catch(() => setAccounts({}));
  }, [api]);

  const fetchPage = useCallback(
    async (reset: boolean, from: string | null) => {
      const id = ++reqId.current;
      setLoad({ status: "loading" });
      try {
        const page = await api.events(user, { ...query, cursor: reset ? null : from, limit: PAGE });
        if (id !== reqId.current) return;
        setEvents((prev) => (reset ? page.events : [...prev, ...page.events]));
        setCursor(page.cursor);
        setDone(!page.cursor);
        setLoad({ status: "idle" });
      } catch (e) {
        if (id !== reqId.current) return;
        setLoad({ status: "error", message: e instanceof Error ? e.message : String(e) });
      }
    },
    [api, user, query],
  );

  useEffect(() => {
    // Fetching on filter/user change is the intended use of an effect; fetchPage(reset)
    // marks loading and then replaces the list.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchPage(true, null);
  }, [fetchPage]);

  // Infinite scroll; the "Load more" button remains for keyboard and screen-reader users.
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const obs = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && !done && load.status === "idle" && cursor) {
        void fetchPage(false, cursor);
      }
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, [cursor, done, load.status, fetchPage]);

  const days = useMemo(() => buildTimeline(events, collapse), [events, collapse]);

  const update = (next: Record<string, string | undefined>) => {
    const p = new URLSearchParams(params);
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined || v === "") p.delete(k);
      else p.set(k, v);
    }
    setParams(p, { replace: true });
  };

  return (
    <section aria-labelledby="tl-heading">
      <p className="crumbs">
        <Link to="/">Users</Link> / <span>{user}</span>
      </p>
      <h1 id="tl-heading">{user}</h1>
      <UserPicker
        current={user}
        onSelect={(u) => navigate({ pathname: `/users/${encodeURIComponent(u)}`, search: params.toString() })}
      />
      <Filters params={params} accounts={accounts} onChange={update} />
      {load.status === "error" && (
        <p role="alert" className="error">
          Could not load events: {load.message}{" "}
          <button type="button" onClick={() => void fetchPage(events.length === 0, cursor)}>Retry</button>
        </p>
      )}
      {events.length === 0 && load.status === "idle" && (
        <p className="empty">
          {query.readOnly === false
            ? "No sign-ins or changes match these filters. Turn on “Show browsing” to see read-only activity."
            : "No events match these filters."}
        </p>
      )}
      <div className="timeline">
        {days.map((d) => (
          <section key={d.day} aria-labelledby={`day-${d.day}`} className="day">
            <h2 id={`day-${d.day}`}>
              <time dateTime={d.day}>{d.day}</time> <span className="muted">UTC</span>
            </h2>
            {d.sessions.map((s) => (
              <Session key={s.id} session={s} accounts={accounts} onSelect={setSelected} />
            ))}
          </section>
        ))}
      </div>
      <div ref={sentinel} />
      {load.status === "loading" && <p role="status">Loading events…</p>}
      {!done && cursor && load.status === "idle" && (
        <button type="button" className="more" onClick={() => void fetchPage(false, cursor)}>
          Load more
        </button>
      )}
      {done && events.length > 0 && <p className="muted end">End of recorded activity for these filters.</p>}
      {selected && (
        <EventDetail key={selected.eventId} event={selected} accounts={accounts} onClose={() => setSelected(null)} />
      )}
    </section>
  );
}

function Session({
  session,
  accounts,
  onSelect,
}: {
  session: SessionBlock;
  accounts: Accounts;
  onSelect: (e: TrailEvent) => void;
}) {
  const title = session.portal
    ? `Identity Center access portal`
    : `${accountLabel(session.accountId, accounts)} as ${session.permissionSet ?? "?"}`;
  const tldr = sessionTldr(session);
  return (
    <article className={`session ${session.portal ? "portal" : ""}`} aria-label={title}>
      <header>
        <strong>{title}</strong>
        {session.startedAt && <span className="muted"> · session started {timeOf(session.startedAt)}</span>}
        <span className="muted"> · {session.count} events</span>
        {tldr && (
          <p className="tldr" aria-label={`Session summary: ${tldr}`}>
            {(["delete", "create", "change"] as const).map((a) =>
              session.summary[a] ? (
                <span key={a} className={`pill act-${a}`}>
                  {ACTION_ICONS[a]} {session.summary[a]} {a === "change" ? "changed" : `${a}d`}
                </span>
              ) : null,
            )}
            {session.summary.failed ? <span className="pill failed">! {session.summary.failed} failed</span> : null}
          </p>
        )}
      </header>
      <ol className="events">
        {session.rows.map((r) => (
          <RowView key={r.id} row={r} accounts={accounts} onSelect={onSelect} />
        ))}
      </ol>
    </article>
  );
}

function RowView({ row, accounts, onSelect }: { row: Row; accounts: Accounts; onSelect: (e: TrailEvent) => void }) {
  const [open, setOpen] = useState(false);
  if (row.kind === "event") return <EventRow event={row.event} times={row.times} accounts={accounts} onSelect={onSelect} />;
  const first = row.events[row.events.length - 1].eventTime;
  const last = row.events[0].eventTime;
  return (
    <li className="act-read collapsed">
      <button type="button" className="link" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="icon" aria-hidden="true">{ACTION_ICONS.read}</span>
        {row.events.length} read-only calls{" "}
        <span className="muted">
          ({timeOf(first)}–{timeOf(last)})
        </span>
      </button>
      {open && (
        <ol className="events nested">
          {row.events.map((e) => (
            <EventRow key={e.eventId} event={e} accounts={accounts} onSelect={onSelect} />
          ))}
        </ol>
      )}
    </li>
  );
}

function EventRow({
  event,
  times,
  accounts,
  onSelect,
}: {
  event: TrailEvent;
  times?: number;
  accounts: Accounts;
  onSelect: (e: TrailEvent) => void;
}) {
  const action = actionOf(event);
  return (
    <li className={`act-${action}${event.errorCode ? " failed" : ""}`}>
      <button type="button" className="event" onClick={() => onSelect(event)}>
        <time dateTime={event.eventTime}>{timeOf(event.eventTime)}</time>
        <span className="badge">
          <span className="icon" aria-hidden="true">{ACTION_ICONS[action]}</span>
          {ACTION_LABELS[action]}
          {event.errorCode ? " (failed)" : ""}
        </span>
        <span className="what">
          {summarize(event, accounts)}
          {times && times > 1 ? <span className="muted"> ×{times}</span> : null}
        </span>
        {event.resources?.[0] && <span className="res">{event.resources[0]}</span>}
        {event.errorCode && <span className="err">{event.errorCode}</span>}
        <span className="muted region">{event.region}</span>
      </button>
    </li>
  );
}
