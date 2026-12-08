import React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { GovernancePanel } from "./GovernancePanel";

describe("GovernancePanel", () => {
  it("renders governance posture, toggles kill-switch, and resolves A2UI approval cards", async () => {
    const onToggleKillSwitch = vi.fn();
    const onResolveSurfaceAction = vi.fn();
    const user = userEvent.setup();

    render(
      <GovernancePanel
        posture={{
          killSwitchActive: false,
          sandboxKind: "mxc-session",
          a2aProtocolVersion: "1.0.0",
        }}
        cards={[
          {
            surfaceId: "approval-req-9",
            title: "Approval Required: bash",
            severity: "warning",
            summary: "Run verification script",
            requestId: "req-9",
          },
        ]}
        onToggleKillSwitch={onToggleKillSwitch}
        onResolveSurfaceAction={onResolveSurfaceAction}
      />
    );

    expect(screen.getByTestId("kill-switch-badge")).toHaveTextContent("运行正常");
    expect(screen.getByText(/mxc-session/)).toBeInTheDocument();
    expect(screen.getByText("Approval Required: bash")).toBeInTheDocument();

    const killBtn = screen.getByRole("button", { name: "触发急停" });
    expect(killBtn.className).toContain("btn");
    await user.click(killBtn);
    expect(onToggleKillSwitch).toHaveBeenCalledWith(true);

    const allowBtn = screen.getByRole("button", { name: "允许" });
    expect(allowBtn.className).toContain("btn");
    await user.click(allowBtn);
    expect(onResolveSurfaceAction).toHaveBeenCalledWith("req-9", "allow");
  });
});
