import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useApi } from "../api";
import type { UserSummary } from "../types";

type State = { status: "loading" } | { status: "error"; message: string } | { status: "ok"; users: UserSummary[] };

export function formatTime(iso?: string): string {
  return iso ? iso.replace("T", " ").replace("Z", " UTC") : "–";
}

export function UsersPage() {
  const api = useApi();
  const [state, setState] = useState<State>({ status: "loading" });
  const [search, setSearch] = useState("");

  useEffect(() => {
    let live = true;
    api
      .users()
      .then((users) => live && setState({ status: "ok", users }))
      .catch((e: Error) => live && setState({ status: "error", message: e.message }));
    return () => {
      live = false;
    };
  }, [api]);

  const filtered = useMemo(() => {
    if (state.status !== "ok") return [];
    const q = search.trim().toLowerCase();
    if (!q) return state.users;
    return state.users.filter((u) =>
      [u.user, u.username, u.displayName, u.email, u.userId].some((v) => v?.toLowerCase().includes(q)),
    );
  }, [state, search]);

  return (
    <section aria-labelledby="users-heading">
      <h1 id="users-heading">Users</h1>
      <label className="search">
        <span>Search users</span>
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="name or email" />
      </label>
      {state.status === "loading" && <p role="status">Loading users…</p>}
      {state.status === "error" && <p role="alert" className="error">Could not load users: {state.message}</p>}
      {state.status === "ok" && state.users.length === 0 && (
        <p className="empty">
          No activity recorded yet. Events appear about 5–15 minutes after they happen in AWS.
        </p>
      )}
      {state.status === "ok" && state.users.length > 0 && filtered.length === 0 && (
        <p className="empty">No users match “{search}”.</p>
      )}
      {filtered.length > 0 && (
        <table className="users">
          <thead>
            <tr>
              <th scope="col">User</th>
              <th scope="col">Name</th>
              <th scope="col">Last seen</th>
              <th scope="col">Events</th>
              <th scope="col">Accounts</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((u) => (
              <tr key={u.user}>
                <td>
                  <Link to={`/users/${encodeURIComponent(u.user)}`}>{u.username ?? u.user}</Link>
                </td>
                <td>{u.displayName ?? "–"}</td>
                <td>
                  <time dateTime={u.lastSeen}>{formatTime(u.lastSeen)}</time>
                </td>
                <td className="num">{u.eventCount ?? 0}</td>
                <td className="num">{u.accounts?.length ?? 0}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
