import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { fakeApi, renderAt } from "../test/helpers";
import { UsersPage } from "./UsersPage";

const users = [
  { user: "jane@example.com", username: "jane@example.com", displayName: "Jane Doe", lastSeen: "2026-11-02T09:00:00Z", eventCount: 12, accounts: ["1", "2"] },
  { user: "bob@example.com", username: "bob@example.com", displayName: "Bob Ops", lastSeen: "2026-11-01T09:00:00Z", eventCount: 3, accounts: ["1"] },
];

describe("UsersPage", () => {
  it("shows loading then users with links", async () => {
    renderAt("/", "/", <UsersPage />, fakeApi({ users: vi.fn().mockResolvedValue(users) }));
    expect(screen.getByRole("status")).toHaveTextContent("Loading users");
    const link = await screen.findByRole("link", { name: "jane@example.com" });
    expect(link).toHaveAttribute("href", "/users/jane%40example.com");
    expect(screen.getByText("Bob Ops")).toBeInTheDocument();
  });

  it("filters by search across name and email", async () => {
    renderAt("/", "/", <UsersPage />, fakeApi({ users: vi.fn().mockResolvedValue(users) }));
    await screen.findByText("Jane Doe");
    await userEvent.type(screen.getByRole("searchbox", { name: /search users/i }), "ops");
    expect(screen.queryByText("Jane Doe")).not.toBeInTheDocument();
    expect(screen.getByText("Bob Ops")).toBeInTheDocument();
    await userEvent.clear(screen.getByRole("searchbox"));
    await userEvent.type(screen.getByRole("searchbox"), "nobody");
    expect(screen.getByText(/No users match/)).toBeInTheDocument();
  });

  it("shows empty state", async () => {
    renderAt("/", "/", <UsersPage />, fakeApi());
    expect(await screen.findByText(/No activity recorded yet/)).toBeInTheDocument();
  });

  it("shows errors", async () => {
    renderAt("/", "/", <UsersPage />, fakeApi({ users: vi.fn().mockRejectedValue(new Error("HTTP 500")) }));
    expect(await screen.findByRole("alert")).toHaveTextContent("HTTP 500");
  });
});
