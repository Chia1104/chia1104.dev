import { describe, expect, it } from "vitest";

import {
  AgentProvider,
  HOUSE_ACCESS,
  NO_ACCESS,
  UnknownAgentModelError,
} from "@chia/agent-runtime/models";

import {
  assertWritingModel,
  DEFAULT_WRITING_MODEL,
  isWritingModel,
  listWritingModels,
  WRITING_SESSION_DEFAULTS,
} from "../src/models.ts";

/**
 * Pins the filter shape: a predicate that is too generous exposes every gateway vendor to an
 * agent with publish rights.
 */

describe("isWritingModel", () => {
  it("admits the two vendors the agent is built against, through the gateway", () => {
    expect(
      isWritingModel(
        {
          providerId: AgentProvider.Gateway,
          modelId: "anthropic/claude-sonnet-5",
        },
        NO_ACCESS
      )
    ).toBe(true);
    expect(
      isWritingModel(
        { providerId: AgentProvider.Gateway, modelId: "openai/gpt-5.4" },
        NO_ACCESS
      )
    ).toBe(true);
  });

  it("refuses the gateway's other vendors", () => {
    for (const modelId of [
      "google/gemini-3.1-pro",
      "xai/grok-4",
      "meta/llama-4",
    ]) {
      expect(
        isWritingModel(
          { providerId: AgentProvider.Gateway, modelId },
          NO_ACCESS
        )
      ).toBe(false);
    }
  });

  it("admits any model on a native provider", () => {
    expect(
      isWritingModel(
        { providerId: AgentProvider.OpenAI, modelId: "gpt-5.2" },
        NO_ACCESS
      )
    ).toBe(true);
    expect(
      isWritingModel(
        { providerId: AgentProvider.Anthropic, modelId: "claude-opus-5" },
        NO_ACCESS
      )
    ).toBe(true);
  });

  it("refuses a provider the agent does not know", () => {
    expect(
      isWritingModel(
        { providerId: "openrouter", modelId: "gpt-5.2" },
        NO_ACCESS
      )
    ).toBe(false);
  });
});

/**
 * `isWritingModel` admits any native id, so this gate checks the catalogue before persist.
 */
describe("assertWritingModel", () => {
  it("accepts a pair that exists in the catalogue", () => {
    expect(() =>
      assertWritingModel(DEFAULT_WRITING_MODEL, NO_ACCESS)
    ).not.toThrow();
    expect(() =>
      assertWritingModel(
        { providerId: AgentProvider.OpenAI, modelId: "gpt-5.2" },
        HOUSE_ACCESS
      )
    ).not.toThrow();
  });

  it("rejects an id policy admits but the catalogue has never heard of", () => {
    expect(() =>
      assertWritingModel(
        { providerId: AgentProvider.OpenAI, modelId: "gpt-does-not-exist" },
        HOUSE_ACCESS
      )
    ).toThrow(UnknownAgentModelError);
  });

  it("rejects a vendor outside the gateway's admitted set", () => {
    expect(() =>
      assertWritingModel(
        {
          providerId: AgentProvider.Gateway,
          modelId: "google/gemini-3.1-pro",
        },
        HOUSE_ACCESS
      )
    ).toThrow(UnknownAgentModelError);
  });

  it("accepts a native model even with no key registered", () => {
    expect(() =>
      assertWritingModel(
        { providerId: AgentProvider.Anthropic, modelId: "claude-opus-5" },
        NO_ACCESS
      )
    ).not.toThrow();
  });
});

describe("listWritingModels", () => {
  it("offers both vendors through the gateway and nothing else from it", () => {
    const gateway = listWritingModels(NO_ACCESS).filter(
      (model) => model.providerId === AgentProvider.Gateway
    );
    const usable = gateway.filter((model) => !model.requiresApiKey);

    expect(usable.length).toBeGreaterThan(0);
    expect(
      usable.every(
        (model) =>
          model.modelId.startsWith("anthropic/") ||
          model.modelId.startsWith("openai/")
      )
    ).toBe(true);
    expect(
      gateway
        .filter((model) => model.modelId.startsWith("google/"))
        .every((model) => model.requiresApiKey)
    ).toBe(true);
  });

  it("includes both native providers, flagged until that key is registered", () => {
    const native = listWritingModels(NO_ACCESS).filter(
      (model) => model.providerId !== AgentProvider.Gateway
    );

    expect(new Set(native.map((model) => model.providerId))).toEqual(
      new Set([AgentProvider.OpenAI, AgentProvider.Anthropic])
    );
    expect(native.every((model) => model.requiresApiKey)).toBe(true);
  });
});

describe("WRITING_SESSION_DEFAULTS", () => {
  it("defaults a new session to the gateway", () => {
    expect(WRITING_SESSION_DEFAULTS.providerId).toBe(AgentProvider.Gateway);
    expect(isWritingModel(DEFAULT_WRITING_MODEL, NO_ACCESS)).toBe(true);
  });
});
