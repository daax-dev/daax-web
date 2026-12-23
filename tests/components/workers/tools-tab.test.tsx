import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

// A native select stands in for the Radix one, which jsdom cannot open.
vi.mock("@/components/ui/select", async () => {
  type P = { children?: React.ReactNode; value?: string; disabled?: boolean };
  const Pass = ({ children }: P) => <>{children}</>;
  return {
    Select: ({ children }: P) => <div>{children}</div>,
    SelectTrigger: () => null,
    SelectValue: () => null,
    SelectContent: Pass,
    SelectItem: ({ children, value, disabled }: P) => (
      <button data-testid={`item-${value}`} disabled={disabled}>
        {children}
      </button>
    ),
  };
});
vi.mock("@/components/workers/api", () => ({
  workersApi: { mcpCatalog: async () => ({ state: { mcps: [] } }) },
}));

import { ToolsTab } from "@/components/workers/ToolsTab";
import type { WorkerSummary } from "@/types/workers";

afterEach(cleanup);

const worker = {
  engine: "claude-cli",
  model: null,
  autonomy: "propose",
  mcpServers: [],
} as unknown as WorkerSummary;
const cli = { available: true, note: "n" };

const show = (agentSdk: {
  available: boolean;
  note: string;
  refused?: boolean;
}) =>
  render(
    <ToolsTab
      worker={worker}
      engines={{ "claude-cli": cli, "codex-cli": cli, "agent-sdk": agentSdk }}
      onSave={async () => undefined}
    />,
  );
const disabled = (id: string) =>
  (screen.getByTestId(`item-${id}`) as HTMLButtonElement).disabled;

describe("ToolsTab engine choice", () => {
  it("disables an engine the server refuses", async () => {
    show({ available: false, refused: true, note: "n" });
    await screen.findByTestId("tools-tab");
    expect(disabled("agent-sdk")).toBe(true);
    expect(disabled("claude-cli")).toBe(false);
  });

  it("keeps an engine that is only missing its setup selectable", async () => {
    show({ available: false, note: "n" });
    await screen.findByTestId("tools-tab");
    expect(disabled("agent-sdk")).toBe(false);
  });
});
