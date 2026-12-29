import { type FormEvent, useState } from "react";
import { ACTION_LABELS } from "../timeline";
import type { Accounts, Action } from "../types";

const ACTIONS: Action[] = ["delete", "create", "change", "signin"];

export function Filters({
  params,
  accounts,
  onChange,
}: {
  params: URLSearchParams;
  accounts: Accounts;
  onChange: (next: Record<string, string | undefined>) => void;
}) {
  const [q, setQ] = useState(params.get("q") ?? "");
  const browse = params.get("browse") === "1";
  const actions = new Set((params.get("action") ?? "").split(",").filter(Boolean));

  const toggleAction = (a: Action) => {
    const next = new Set(actions);
    if (next.has(a)) next.delete(a);
    else next.add(a);
    onChange({ action: [...next].join(",") || undefined });
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onChange({ q: q.trim() || undefined });
  };

  return (
    <form className="filters" onSubmit={submit} aria-label="Filters">
      <label>
        <span>From</span>
        <input type="date" value={params.get("from") ?? ""} onChange={(e) => onChange({ from: e.target.value })} />
      </label>
      <label>
        <span>To</span>
        <input type="date" value={params.get("to") ?? ""} onChange={(e) => onChange({ to: e.target.value })} />
      </label>
      <label>
        <span>Account</span>
        <select value={params.get("account") ?? ""} onChange={(e) => onChange({ account: e.target.value })}>
          <option value="">All accounts</option>
          {Object.entries(accounts)
            .sort((a, b) => a[1].localeCompare(b[1]))
            .map(([id, name]) => (
              <option key={id} value={id}>
                {name} ({id})
              </option>
            ))}
        </select>
      </label>
      <fieldset>
        <legend>Only</legend>
        {ACTIONS.map((a) => (
          <label key={a} className={`chip act-${a}`}>
            <input type="checkbox" checked={actions.has(a)} onChange={() => toggleAction(a)} />
            {ACTION_LABELS[a]}
          </label>
        ))}
      </fieldset>
      <label className="chip">
        <input
          type="checkbox"
          checked={browse}
          onChange={(e) => onChange({ browse: e.target.checked ? "1" : undefined, expand: undefined })}
        />
        Show browsing (read-only calls)
      </label>
      {browse && (
        <label className="chip">
          <input
            type="checkbox"
            checked={params.get("expand") === "1"}
            onChange={(e) => onChange({ expand: e.target.checked ? "1" : undefined })}
          />
          Expand read-only runs
        </label>
      )}
      <label className="search">
        <span>Search</span>
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="action, resource, IP…" />
      </label>
      <button type="submit">Apply</button>
    </form>
  );
}
