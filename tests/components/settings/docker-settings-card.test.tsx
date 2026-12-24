/**
 * Settings > Docker Configuration (#555). The network that containers join is
 * set by the operator in daax's environment, so the card must not offer it.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("tab=user"),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/hooks/use-admin-access", () => ({
  useAdminAccess: () => ({ isAdmin: false, loading: false }),
}));
vi.mock("@/lib/project-context", () => ({
  useProject: () => ({ refreshDirectories: vi.fn() }),
}));
vi.mock("@/components/settings/ContainerImageSelector", () => ({
  ContainerImageSelector: () => null,
}));

import SettingsPage from "@/app/settings/page";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({})),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("the Docker card offers no network", async () => {
  render(<SettingsPage />);
  await screen.findByText("Docker Configuration");
  expect(screen.queryByText(/docker network/i)).toBeNull();
  expect(screen.queryByPlaceholderText("daax-net")).toBeNull();
});

it("the container image still shows and saves", async () => {
  render(<SettingsPage />);
  const image = await screen.findByLabelText("Default Container Image");
  fireEvent.change(image, { target: { value: "jpoley/daax-agents:mine" } });
  fireEvent.click(screen.getByRole("button", { name: /save settings/i }));
  await waitFor(() =>
    expect(localStorage.setItem).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('"containerImage":"jpoley/daax-agents:mine"'),
    ),
  );
});
