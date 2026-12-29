import { createContext, type ReactNode, useContext, useMemo } from "react";
import { useAuth } from "./auth";
import type { Accounts, EventsPage, TrailEvent, UserSummary } from "./types";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface EventQuery {
  from?: string;
  to?: string;
  account?: string;
  category?: string;
  action?: string;
  readOnly?: boolean;
  q?: string;
  cursor?: string | null;
  limit?: number;
}

export interface Api {
  users(): Promise<UserSummary[]>;
  accounts(): Promise<Accounts>;
  events(user: string, q: EventQuery): Promise<EventsPage>;
  detail(rawKey: string, eventId: string): Promise<Record<string, unknown>>;
}

export function createApi(base: string, token: () => string, onUnauthorized: () => void): Api {
  const get = async <T,>(path: string, params?: Record<string, string | undefined>): Promise<T> => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== "") qs.set(k, v);
    const url = `${base}${path}${qs.size ? `?${qs}` : ""}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token()}` } });
    if (res.status === 401) onUnauthorized();
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      throw new ApiError(res.status, body.message ?? `HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  };
  return {
    users: async () => (await get<{ users: UserSummary[] }>("/users")).users,
    accounts: async () => (await get<{ accounts: Accounts }>("/accounts")).accounts,
    events: (user, q) =>
      get<EventsPage>(`/users/${encodeURIComponent(user)}/events`, {
        from: q.from,
        to: q.to,
        account: q.account,
        category: q.category,
        action: q.action,
        readOnly: q.readOnly === false ? "false" : undefined,
        q: q.q,
        cursor: q.cursor ?? undefined,
        limit: q.limit ? String(q.limit) : undefined,
      }),
    detail: async (rawKey, eventId) =>
      (await get<{ event: Record<string, unknown> }>("/events/detail", { rawKey, eventId })).event,
  };
}

const ApiContext = createContext<Api | null>(null);

export function ApiProvider({ api, children }: { api: Api; children: ReactNode }) {
  return <ApiContext.Provider value={api}>{children}</ApiContext.Provider>;
}

/** API client bound to the signed-in user's ID token; re-authenticates on 401. */
export function AuthenticatedApi({ base, children }: { base: string; children: ReactNode }) {
  const { user, signIn } = useAuth();
  const api = useMemo(
    () => createApi(base, () => user.id_token ?? "", () => void signIn()),
    // signIn is stable in behaviour; rebuild only when the token changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [base, user],
  );
  return <ApiProvider api={api}>{children}</ApiProvider>;
}

export function useApi(): Api {
  const a = useContext(ApiContext);
  if (!a) throw new Error("useApi outside ApiProvider");
  return a;
}

export type { TrailEvent };
