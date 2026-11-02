import { User, UserManager, WebStorageStateStore } from "oidc-client-ts";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import type { RuntimeConfig } from "./config";

export interface Auth {
  user: User;
  token: () => string;
  signOut: () => Promise<void>;
  signIn: () => Promise<void>;
}

const AuthContext = createContext<Auth | null>(null);

export function useAuth(): Auth {
  const a = useContext(AuthContext);
  if (!a) throw new Error("useAuth outside AuthProvider");
  return a;
}

export function createUserManager(cfg: RuntimeConfig, origin = window.location.origin): UserManager {
  return new UserManager({
    authority: cfg.authority,
    client_id: cfg.clientId,
    redirect_uri: `${origin}/callback`,
    post_logout_redirect_uri: `${origin}/`,
    response_type: "code",
    scope: "openid email profile",
    extraQueryParams: cfg.identityProvider ? { identity_provider: cfg.identityProvider } : {},
    userStore: new WebStorageStateStore({ store: window.sessionStorage }),
    automaticSilentRenew: true,
  });
}

export function logoutUrl(cfg: RuntimeConfig, origin = window.location.origin): string {
  const q = new URLSearchParams({ client_id: cfg.clientId, logout_uri: `${origin}/` });
  return `${cfg.cognitoDomain}/logout?${q}`;
}

type State = { status: "loading" } | { status: "ready"; user: User } | { status: "error"; message: string };

/** Ensures a signed-in user: handles /callback, otherwise redirects to sign-in. */
export function AuthProvider({
  config,
  manager,
  children,
}: {
  config: RuntimeConfig;
  manager: UserManager;
  children: ReactNode;
}) {
  const [state, setState] = useState<State>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        if (window.location.pathname === "/callback") {
          const user = await manager.signinRedirectCallback();
          const returnTo = (user.state as { returnTo?: string } | undefined)?.returnTo ?? "/";
          window.history.replaceState({}, "", returnTo.startsWith("/") && !returnTo.startsWith("//") ? returnTo : "/");
          if (!cancelled) setState({ status: "ready", user });
          return;
        }
        const user = await manager.getUser();
        if (user && !user.expired) {
          if (!cancelled) setState({ status: "ready", user });
          return;
        }
        await manager.signinRedirect({ state: { returnTo: window.location.pathname + window.location.search } });
      } catch (e) {
        if (!cancelled) setState({ status: "error", message: e instanceof Error ? e.message : String(e) });
      }
    };
    void run();
    const onLoaded = (user: User) => setState({ status: "ready", user });
    manager.events.addUserLoaded(onLoaded);
    return () => {
      cancelled = true;
      manager.events.removeUserLoaded(onLoaded);
    };
  }, [manager]);

  if (state.status === "loading") return <p className="status" role="status">Signing in…</p>;
  if (state.status === "error")
    return (
      <div className="status error" role="alert">
        <p>Sign-in failed: {state.message}</p>
        <button type="button" onClick={() => void manager.signinRedirect()}>Try again</button>
      </div>
    );

  const auth: Auth = {
    user: state.user,
    token: () => state.user.id_token ?? "",
    signIn: () => manager.signinRedirect({ state: { returnTo: window.location.pathname + window.location.search } }),
    signOut: async () => {
      await manager.removeUser();
      window.location.assign(logoutUrl(config));
    },
  };
  return <AuthContext.Provider value={auth}>{children}</AuthContext.Provider>;
}
