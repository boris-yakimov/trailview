import { useEffect, useMemo, useState } from "react";
import { useApi } from "../api";
import type { UserSummary } from "../types";

/** Drop-down of recorded users by username; `current` is always listed, even if the index doesn't have it. */
export function UserPicker({ current, onSelect }: { current: string; onSelect: (user: string) => void }) {
  const api = useApi();
  const [users, setUsers] = useState<UserSummary[]>([]);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    api
      .users()
      .then((u) => live && setUsers(u))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [api]);

  const options = useMemo(() => {
    const byKey = new Map(users.map((u) => [u.user, u.username ?? u.user]));
    if (current && !byKey.has(current)) byKey.set(current, current);
    return [...byKey].sort((a, b) => a[1].localeCompare(b[1]));
  }, [users, current]);

  return (
    <div className="user-picker">
      <label>
        <span>User</span>
        <select value={current} onChange={(e) => onSelect(e.target.value)}>
          {options.map(([key, username]) => (
            <option key={key} value={key}>
              {username}
            </option>
          ))}
        </select>
      </label>
      {failed && <span className="muted">Could not load the user list.</span>}
    </div>
  );
}
