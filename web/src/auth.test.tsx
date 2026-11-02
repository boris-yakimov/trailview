import { render, screen } from "@testing-library/react";
import type { User, UserManager } from "oidc-client-ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthProvider, createUserManager, logoutUrl, useAuth } from "./auth";
import type { RuntimeConfig } from "./config";

const cfg: RuntimeConfig = {
  region: "eu-central-1",
  authority: "https://cognito-idp.eu-central-1.amazonaws.com/eu-central-1_abc",
  clientId: "client123",
  cognitoDomain: "https://trailview-1.auth.eu-central-1.amazoncognito.com",
  identityProvider: "IdentityCenter",
  apiBase: "/api",
};

function fakeManager(user: Partial<User> | null) {
  return {
    getUser: vi.fn().mockResolvedValue(user),
    signinRedirect: vi.fn().mockResolvedValue(undefined),
    signinRedirectCallback: vi.fn().mockResolvedValue({ ...user, state: { returnTo: "/users/x" } }),
    removeUser: vi.fn(),
    events: { addUserLoaded: vi.fn(), removeUserLoaded: vi.fn() },
  } as unknown as UserManager & { signinRedirect: ReturnType<typeof vi.fn> };
}

function Who() {
  return <p>hello {useAuth().user.profile.email as string}</p>;
}

afterEach(() => window.history.replaceState({}, "", "/"));

describe("AuthProvider", () => {
  it("redirects to sign-in when there is no user, preserving the path", async () => {
    window.history.replaceState({}, "", "/users/jane?q=db");
    const m = fakeManager(null);
    render(<AuthProvider config={cfg} manager={m}><Who /></AuthProvider>);
    await vi.waitFor(() => expect(m.signinRedirect).toHaveBeenCalledWith({ state: { returnTo: "/users/jane?q=db" } }));
    expect(screen.queryByText(/hello/)).not.toBeInTheDocument();
  });

  it("redirects when the session expired", async () => {
    const m = fakeManager({ expired: true, profile: { sub: "1", email: "a@x" } as User["profile"] });
    render(<AuthProvider config={cfg} manager={m}><Who /></AuthProvider>);
    await vi.waitFor(() => expect(m.signinRedirect).toHaveBeenCalled());
  });

  it("renders children for a valid user", async () => {
    const m = fakeManager({ expired: false, id_token: "t", profile: { sub: "1", email: "a@x" } as User["profile"] });
    render(<AuthProvider config={cfg} manager={m}><Who /></AuthProvider>);
    expect(await screen.findByText("hello a@x")).toBeInTheDocument();
    expect(m.signinRedirect).not.toHaveBeenCalled();
  });

  it("completes the callback and returns to the saved path", async () => {
    window.history.replaceState({}, "", "/callback?code=abc&state=xyz");
    const m = fakeManager({ expired: false, profile: { sub: "1", email: "a@x" } as User["profile"] });
    render(<AuthProvider config={cfg} manager={m}><Who /></AuthProvider>);
    expect(await screen.findByText("hello a@x")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/users/x");
  });
});

describe("helpers", () => {
  it("skips the hosted UI by naming the Identity Center IdP", () => {
    const m = createUserManager(cfg, "https://d1.cloudfront.net");
    expect(m.settings.redirect_uri).toBe("https://d1.cloudfront.net/callback");
    expect(m.settings.extraQueryParams).toEqual({ identity_provider: "IdentityCenter" });
    expect(m.settings.response_type).toBe("code");
  });
  it("builds the Cognito logout URL", () => {
    expect(logoutUrl(cfg, "https://d1.cloudfront.net")).toBe(
      "https://trailview-1.auth.eu-central-1.amazoncognito.com/logout?client_id=client123&logout_uri=https%3A%2F%2Fd1.cloudfront.net%2F",
    );
  });
});
