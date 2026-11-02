import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { vi } from "vitest";
import { type Api, ApiProvider } from "../api";
import type { TrailEvent } from "../types";

export function fakeApi(overrides: Partial<Api> = {}): Api {
  return {
    users: vi.fn().mockResolvedValue([]),
    accounts: vi.fn().mockResolvedValue({}),
    events: vi.fn().mockResolvedValue({ events: [], cursor: null }),
    detail: vi.fn().mockResolvedValue({}),
    ...overrides,
  };
}

export function renderAt(path: string, routePath: string, element: ReactNode, api: Api) {
  return render(
    <ApiProvider api={api}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path={routePath} element={element} />
        </Routes>
      </MemoryRouter>
    </ApiProvider>,
  );
}

let n = 0;
export function ev(partial: Partial<TrailEvent>): TrailEvent {
  n++;
  const id = partial.eventId ?? `e${String(n).padStart(8, "0")}`;
  const t = partial.eventTime ?? "2026-11-02T09:00:00Z";
  return {
    sk: `${t}#${id}`,
    eventId: id,
    eventTime: t,
    eventSource: "ec2.amazonaws.com",
    eventName: "DescribeInstances",
    readOnly: true,
    category: "read",
    accountId: "222222222222",
    permissionSet: "Prod-Admin",
    sessionKey: "222222222222:Prod-Admin:2026-11-02T08:59:00Z",
    region: "eu-central-1",
    rawKey: "AWSLogs/o-x/222222222222/CloudTrail/eu-central-1/2026/11/02/f.json.gz",
    ...partial,
  };
}
