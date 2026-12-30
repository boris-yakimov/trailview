/**
 * Demo entry point: the real trailview SPA (web/src) with sign-in stubbed out and an in-memory
 * API serving the fictional data in data.ts. Used only to record the website's screen capture.
 */
import { User, type UserManager } from "oidc-client-ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "../../web/src/App";
import { type Api, ApiProvider, type EventQuery } from "../../web/src/api";
import { AuthProvider } from "../../web/src/auth";
import type { RuntimeConfig } from "../../web/src/config";
import "../../web/src/styles.css";
import type { TrailEvent } from "../../web/src/types";
import { accounts, events, users } from "./data";

const config: RuntimeConfig = {
  region: "eu-central-1",
  authority: "https://example.invalid",
  clientId: "demo",
  cognitoDomain: "https://example.invalid",
  identityProvider: null,
  apiBase: "/api",
};

const now = Math.floor(Date.now() / 1000);
const user = new User({
  id_token: "demo",
  access_token: "demo",
  token_type: "Bearer",
  scope: "openid email profile",
  expires_at: now + 86400,
  profile: { sub: "demo", iss: "https://example.invalid", aud: "demo", exp: now + 86400, iat: now, email: "admin@example.com" },
});

const manager = {
  getUser: async () => user,
  signinRedirect: async () => {},
  signinRedirectCallback: async () => user,
  removeUser: async () => {},
  events: { addUserLoaded: () => {}, removeUserLoaded: () => {} },
} as unknown as UserManager;

const delay = <T,>(v: T, ms = 150) => new Promise<T>((r) => setTimeout(() => r(v), ms));

function matches(e: TrailEvent, q: EventQuery): boolean {
  const day = e.eventTime.slice(0, 10);
  if (q.from && day < q.from) return false;
  if (q.to && day > q.to) return false;
  if (q.account && ![e.accountId, e.targetAccountId].includes(q.account)) return false;
  if (q.readOnly === false && e.action === "read") return false;
  const actions = (q.action ?? "").split(",").filter(Boolean);
  if (actions.length && !actions.includes(e.action ?? "")) return false;
  if (q.q) {
    const hay = [e.eventName, e.eventSource, e.region, e.accountId, e.errorCode, e.permissionSet, e.sourceIp, ...(e.resources ?? [])]
      .join(" ")
      .toLowerCase();
    if (!hay.includes(q.q.toLowerCase())) return false;
  }
  return true;
}

function rawEvent(e: TrailEvent): Record<string, unknown> {
  const portal = !e.sessionKey;
  return {
    eventVersion: "1.10",
    userIdentity: portal
      ? { type: "IdentityCenterUser", accountId: e.accountId, onBehalfOf: { userId: "93a7a2c4-demo", identityStoreArn: "arn:aws:identitystore::999999999999:identitystore/d-0000000000" } }
      : {
          type: "AssumedRole",
          arn: `arn:aws:sts::${e.accountId}:assumed-role/AWSReservedSSO_${e.permissionSet}_0123456789abcdef/${e.username}`,
          accountId: e.accountId,
          sessionContext: { attributes: { creationDate: e.sessionKey?.split(":").slice(2).join(":"), mfaAuthenticated: "false" } },
        },
    eventTime: e.eventTime,
    eventSource: e.eventSource,
    eventName: e.eventName,
    awsRegion: e.region,
    sourceIPAddress: e.sourceIp,
    userAgent: e.userAgent,
    ...(e.errorCode ? { errorCode: e.errorCode, errorMessage: e.errorMessage } : {}),
    requestParameters: e.requestParameters ? JSON.parse(e.requestParameters) : null,
    responseElements: null,
    eventID: e.eventId,
    readOnly: e.readOnly,
    eventType: "AwsApiCall",
    managementEvent: true,
    recipientAccountId: e.accountId,
    eventCategory: "Management",
  };
}

const api: Api = {
  users: () => delay(users),
  accounts: () => delay(accounts, 50),
  events: (u, q) => delay({ events: (events[u] ?? []).filter((e) => matches(e, q)), cursor: null }),
  detail: (_rawKey, eventId) => {
    const e = Object.values(events).flat().find((x) => x.eventId === eventId);
    return e ? delay(rawEvent(e), 300) : Promise.reject(new Error("event not found"));
  },
};

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AuthProvider config={config} manager={manager}>
      <ApiProvider api={api}>
        <App />
      </ApiProvider>
    </AuthProvider>
  </StrictMode>,
);
