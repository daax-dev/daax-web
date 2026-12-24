/** The Digital Workers card follows the same access rule as its nav item. */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const access = vi.hoisted(() => ({ isAdmin: false }));
vi.mock("@/hooks/use-admin-access", () => ({
  useAdminAccess: () => ({ ...access, permissions: [], loading: false }),
}));
import HomePage from "@/app/page";

describe("homepage cards", () => {
  it.each([true, false])("workers card, admin=%s", (isAdmin) => {
    access.isAdmin = isAdmin;
    render(<HomePage />);
    expect(screen.getByText("AI Coding")).toBeInTheDocument();
    expect(screen.queryAllByText("Digital Workers")).toHaveLength(
      isAdmin ? 1 : 0,
    );
  });
});
