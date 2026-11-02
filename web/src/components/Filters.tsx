import { type FormEvent, useState } from "react";
import { CATEGORY_LABELS } from "../timeline";
import type { Accounts, Category } from "../types";

const CATS = Object.keys(CATEGORY_LABELS) as Category[];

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
  const cats = new Set((params.get("category") ?? "").split(",").filter(Boolean));

  const toggleCat = (c: Category) => {
    const next = new Set(cats);
    if (next.has(c)) next.delete(c);
    else next.add(c);
    onChange({ category: [...next].join(",") || undefined });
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
        <legend>Type</legend>
        {CATS.map((c) => (
          <label key={c} className="chip">
            <input type="checkbox" checked={cats.has(c)} onChange={() => toggleCat(c)} />
            {CATEGORY_LABELS[c]}
          </label>
        ))}
      </fieldset>
      <label className="chip">
        <input
          type="checkbox"
          checked={params.get("readOnly") !== "false"}
          onChange={(e) => onChange({ readOnly: e.target.checked ? undefined : "false" })}
        />
        Include read-only calls
      </label>
      <label className="chip">
        <input
          type="checkbox"
          checked={params.get("expand") === "1"}
          onChange={(e) => onChange({ expand: e.target.checked ? "1" : undefined })}
        />
        Expand read-only runs
      </label>
      <label className="search">
        <span>Search</span>
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="action, resource, IP…" />
      </label>
      <button type="submit">Apply</button>
    </form>
  );
}
