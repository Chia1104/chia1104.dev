import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  advance: vi.fn(),
  sleep: vi.fn(),
  title: vi.fn(),
}));

vi.mock("workflow", () => ({ sleep: mocks.sleep }));
vi.mock("../src/steps/agent-session.step", () => ({
  advanceAgentSessionStep: mocks.advance,
  titleAgentSessionStep: mocks.title,
}));

import { agentSessionWorkflow } from "../src/workflows/agent-session.workflow";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.advance.mockResolvedValue({});
  mocks.title.mockResolvedValue(undefined);
});

describe("agentSessionWorkflow", () => {
  it("advances the session with the caller's keys, sleeping as it asks, until it stops", async () => {
    mocks.advance.mockResolvedValueOnce({ sleepMs: 2_000 });
    const session = {
      sessionId: "session-1",
      credentials: { anthropic: "ciphertext" },
    };

    await expect(agentSessionWorkflow(session)).resolves.toEqual({
      sessionId: "session-1",
    });

    expect(mocks.advance.mock.calls).toEqual([[session], [session]]);
    expect(mocks.sleep).toHaveBeenCalledExactlyOnceWith("2000ms");
    expect(mocks.title).not.toHaveBeenCalled();
  });

  it("gives a stopped run's own driver time to end it before taking over", async () => {
    const session = {
      sessionId: "session-1",
      stalledSince: "2026-12-27T13:00:00.000Z",
    };
    mocks.sleep.mockImplementation(() => {
      expect(mocks.advance).not.toHaveBeenCalled();
    });

    await agentSessionWorkflow(session);

    expect(mocks.sleep).toHaveBeenCalledExactlyOnceWith("3s");
    expect(mocks.advance).toHaveBeenCalledExactlyOnceWith(session);
  });

  it("titles a session from its first message, beside the run", async () => {
    await agentSessionWorkflow({ sessionId: "session-1", titleFrom: "Hello" });

    expect(mocks.title).toHaveBeenCalledExactlyOnceWith({
      sessionId: "session-1",
      text: "Hello",
    });
  });
});
