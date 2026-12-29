import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ev, fakeApi, renderAt } from "../test/helpers";
import { TimelinePage, queryFromParams } from "./TimelinePage";

const page1 = [
  ev({ eventId: "w1", eventTime: "2026-11-02T09:10:00Z", category: "write", action: "change", readOnly: false, eventSource: "secretsmanager.amazonaws.com", eventName: "PutSecretValue", resources: ["prod/db"] }),
  ev({ eventId: "r1", eventTime: "2026-11-02T09:09:00Z", action: "read" }),
  ev({ eventId: "r2", eventTime: "2026-11-02T09:08:00Z", action: "read" }),
  ev({ eventId: "r3", eventTime: "2026-11-02T09:07:00Z", action: "read" }),
  ev({ eventId: "x1", eventTime: "2026-11-02T09:06:00Z", category: "error", action: "delete", readOnly: false, errorCode: "AccessDenied", eventName: "DeleteBucket", eventSource: "s3.amazonaws.com" }),
  ev({ eventId: "c1", eventTime: "2026-11-02T09:05:00Z", category: "write", action: "create", readOnly: false, eventSource: "iam.amazonaws.com", eventName: "CreateRole" }),
];
const page2 = [ev({ eventId: "w0", eventTime: "2026-11-01T18:00:00Z", category: "write", action: "change", readOnly: false, eventSource: "rds.amazonaws.com", eventName: "RebootDBInstance" })];

function setup(path = "/users/jane%40example.com") {
  const events = vi
    .fn()
    .mockResolvedValueOnce({ events: page1, cursor: "c1" })
    .mockResolvedValueOnce({ events: page2, cursor: null })
    .mockResolvedValue({ events: [], cursor: null });
  const detail = vi.fn().mockResolvedValue({ eventName: "PutSecretValue", eventID: "w1" });
  const api = fakeApi({ events, detail, accounts: vi.fn().mockResolvedValue({ "222222222222": "Prod" }) });
  renderAt(path, "/users/:user", <TimelinePage />, api);
  return { api, events, detail };
}

describe("TimelinePage", () => {
  it("hides browsing by default and colors actions", async () => {
    const { events } = setup();
    await screen.findByText("secretsmanager:PutSecretValue");
    expect(events).toHaveBeenCalledWith("jane@example.com", expect.objectContaining({ readOnly: false }));
    expect(screen.getByRole("checkbox", { name: "Show browsing (read-only calls)" })).not.toBeChecked();
    expect(screen.queryByRole("checkbox", { name: "Expand read-only runs" })).not.toBeInTheDocument();
    expect(screen.getByText("s3:DeleteBucket").closest("li")).toHaveClass("act-delete", "failed");
    expect(screen.getByText("iam:CreateRole").closest("li")).toHaveClass("act-create");
    expect(screen.getByText("secretsmanager:PutSecretValue").closest("li")).toHaveClass("act-change");
    expect(screen.getByLabelText("Session summary: 1 deleted · 1 created · 1 changed · 1 failed")).toBeInTheDocument();
  });

  it("renders day and session groups with collapsed read-only calls", async () => {
    setup("/users/jane%40example.com?browse=1");
    expect(await screen.findByText("secretsmanager:PutSecretValue")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: /2026-11-02/ })).toBeInTheDocument();
    expect(await screen.findByRole("article", { name: "Prod (222222222222) as Prod-Admin" })).toBeInTheDocument();
    const collapsed = screen.getByRole("button", { name: /3 read-only calls/ });
    expect(collapsed).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(collapsed);
    expect(collapsed).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByText("ec2:DescribeInstances")).toHaveLength(3);
    expect(screen.getByText("AccessDenied")).toBeInTheDocument();
  });

  it("requests the user and loads more pages via the cursor", async () => {
    const { events } = setup();
    await screen.findByText("secretsmanager:PutSecretValue");
    expect(events).toHaveBeenCalledWith("jane@example.com", expect.objectContaining({ cursor: null, limit: 100 }));
    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("rds:RebootDBInstance")).toBeInTheDocument();
    expect(events).toHaveBeenLastCalledWith("jane@example.com", expect.objectContaining({ cursor: "c1" }));
    expect(screen.getByText(/End of recorded activity/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("filters update the query and refetch", async () => {
    const { events } = setup();
    await screen.findByText("secretsmanager:PutSecretValue");
    await userEvent.click(screen.getByRole("checkbox", { name: "Show browsing (read-only calls)" }));
    await waitFor(() => expect(events).toHaveBeenLastCalledWith("jane@example.com", expect.objectContaining({ readOnly: undefined, cursor: null })));
    expect(screen.getByRole("checkbox", { name: "Expand read-only runs" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: "Delete" }));
    await waitFor(() => expect(events).toHaveBeenLastCalledWith("jane@example.com", expect.objectContaining({ action: "delete" })));
    await userEvent.type(screen.getByRole("searchbox", { name: "Search" }), "prod/db");
    await userEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(events).toHaveBeenLastCalledWith("jane@example.com", expect.objectContaining({ q: "prod/db" })));
  });

  it("reads filters from the URL", async () => {
    const { events } = setup("/users/jane?account=222222222222&from=2026-11-01&action=delete,create&q=db");
    await waitFor(() =>
      expect(events).toHaveBeenCalledWith("jane", expect.objectContaining({ account: "222222222222", from: "2026-11-01", action: "delete,create", readOnly: false, q: "db" })),
    );
    expect(queryFromParams(new URLSearchParams("browse=1")).readOnly).toBeUndefined();
    expect(queryFromParams(new URLSearchParams("category=write,error")).category).toBe("write,error");
  });

  it("opens the detail drawer, loads the raw event and closes with Escape", async () => {
    const { detail } = setup();
    await userEvent.click(await screen.findByRole("button", { name: /secretsmanager:PutSecretValue/ }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("prod/db")).toBeInTheDocument();
    expect(await within(dialog).findByLabelText("Raw event JSON")).toHaveTextContent('"eventID": "w1"');
    expect(detail).toHaveBeenCalledWith(page1[0].rawKey, "w1");
    expect(within(dialog).getByRole("button", { name: "Close details" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("switches user from the drop-down and keeps the filters", async () => {
    const users = vi.fn().mockResolvedValue([
      { user: "jane@example.com", username: "jane@example.com" },
      { user: "bob@example.com", username: "bob@example.com" },
    ]);
    const events = vi.fn().mockResolvedValue({ events: page1, cursor: null });
    renderAt("/users/jane%40example.com?account=222222222222", "/users/:user", <TimelinePage />, fakeApi({ users, events }));
    const picker = screen.getByRole("combobox", { name: "User" });
    await screen.findByRole("option", { name: "bob@example.com" });
    expect(picker).toHaveValue("jane@example.com");
    expect(within(picker).getAllByRole("option").map((o) => o.textContent)).toEqual(["bob@example.com", "jane@example.com"]);
    await userEvent.selectOptions(picker, "bob@example.com");
    expect(await screen.findByRole("heading", { level: 1, name: "bob@example.com" })).toBeInTheDocument();
    await waitFor(() =>
      expect(events).toHaveBeenLastCalledWith("bob@example.com", expect.objectContaining({ account: "222222222222", cursor: null })),
    );
  });

  it("lists the current user in the drop-down even if the user list fails", async () => {
    const users = vi.fn().mockRejectedValue(new Error("HTTP 500"));
    renderAt("/users/old%40example.com", "/users/:user", <TimelinePage />, fakeApi({ users }));
    expect(await screen.findByText("Could not load the user list.")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "User" })).toHaveValue("old@example.com");
  });

  it("shows an error with retry", async () => {
    const events = vi.fn().mockRejectedValueOnce(new Error("HTTP 502")).mockResolvedValue({ events: page1, cursor: null });
    renderAt("/users/jane", "/users/:user", <TimelinePage />, fakeApi({ events }));
    expect(await screen.findByRole("alert")).toHaveTextContent("HTTP 502");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("secretsmanager:PutSecretValue")).toBeInTheDocument();
  });
});
