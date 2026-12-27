import { defineAgent } from "@chia1104/motoko-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  TracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as z from "zod";

import { startAgentSession } from "@chia/test/fixtures/agent";

import {
  traceAgentRun,
  traceModelStream,
  traceToolCall,
  withModelSpans,
} from "../src/telemetry.ts";
import { defineAgentTool } from "../src/tools.ts";

const exporter = new InMemorySpanExporter();

beforeAll(() => {
  context.setGlobalContextManager(
    new AsyncLocalStorageContextManager().enable()
  );
  trace.setGlobalTracerProvider(
    new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    })
  );
});

afterAll(() => {
  trace.disable();
  context.disable();
});

beforeEach(() => {
  exporter.reset();
});

const spansNamed = (prefix: string) =>
  exporter.getFinishedSpans().filter((span) => span.name.startsWith(prefix));

const noteTool = (execute: () => Promise<{ text: string }>) =>
  defineAgentTool({
    name: "search",
    description: "Search.",
    label: "Search",
    tier: "read",
    parameters: z.object({ q: z.string() }),
    execute,
  });

const callSearch = () =>
  fauxAssistantMessage([fauxToolCall("search", { q: "hono" }, { id: "1" })], {
    stopReason: "toolUse",
  });

describe("agent telemetry", () => {
  it("records every model request and tool call", async () => {
    const { faux, session } = await startAgentSession(
      defineAgent({
        kind: "test",
        instructions: "",
        tools: [noteTool(() => Promise.resolve({ text: "Found it." }))],
      }),
      {},
      { wrapModels: withModelSpans }
    );
    faux.setResponses([callSearch(), fauxAssistantMessage("Found it.")]);
    const { submissionId } = await session.submit({
      text: "a",
      requestId: "1",
    });
    await session.wait(submissionId);

    expect(
      spansNamed("chat ").map(
        (chat) => chat.attributes["gen_ai.response.finish_reasons"]
      )
    ).toEqual([["toolUse"], ["stop"]]);
    const [tool] = spansNamed("execute_tool");
    expect(tool?.attributes["gen_ai.tool.name"]).toBe("search");
  });

  it("nests what a step runs under it", async () => {
    await traceAgentRun("session-1", "test", () =>
      traceToolCall("search", "1", () => Promise.resolve())
    );
    const [step] = spansNamed("invoke_agent");
    const [tool] = spansNamed("execute_tool");
    expect(tool?.parentSpanContext?.spanId).toBe(step?.spanContext().spanId);
    expect(step?.attributes).toMatchObject({
      "gen_ai.agent.name": "test",
      "gen_ai.conversation.id": "session-1",
    });
  });

  it("marks a provider failure without its message", async () => {
    const { faux, session } = await startAgentSession(
      defineAgent({ kind: "test", instructions: "", tools: [] }),
      {},
      { wrapModels: withModelSpans }
    );
    faux.setResponses([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "503 overloaded",
      }),
    ]);
    const { submissionId } = await session.submit({
      text: "a",
      requestId: "1",
    });
    await session.wait(submissionId);

    const [chat] = spansNamed("chat ");
    expect(chat?.status.code).toBe(SpanStatusCode.ERROR);
    expect(JSON.stringify([chat?.attributes, chat?.events])).not.toContain(
      "overloaded"
    );
  });

  it("records a thrown tool's class but not its message", async () => {
    const { faux, session } = await startAgentSession(
      defineAgent({
        kind: "test",
        instructions: "",
        tools: [
          noteTool(() => Promise.reject(new TypeError("my private note"))),
        ],
      }),
      {},
      { wrapModels: withModelSpans }
    );
    faux.setResponses([callSearch(), fauxAssistantMessage("It failed.")]);
    const { submissionId } = await session.submit({
      text: "a",
      requestId: "1",
    });
    await session.wait(submissionId);

    const [tool] = spansNamed("execute_tool");
    expect(tool?.status.code).toBe(SpanStatusCode.ERROR);
    expect(tool?.attributes["error.type"]).toBe("TypeError");
    expect(JSON.stringify([tool?.attributes, tool?.events])).not.toContain(
      "private note"
    );
  });

  it("counts cache reads and writes in the input token total", async () => {
    const model = fauxProvider({ models: [{ id: "test-model" }] }).getModel();
    const reply = fauxAssistantMessage("Cached.");
    reply.usage = {
      ...reply.usage,
      input: 3,
      cacheRead: 5758,
      cacheWrite: 6174,
    };

    const stream = traceModelStream(model, () => {
      const source = createAssistantMessageEventStream();
      source.push({ type: "done", reason: "stop", message: reply });
      return source;
    });
    await stream.result();
    // The span ends after the stream hands its result on.
    await vi.waitFor(() => expect(spansNamed("chat ")).toHaveLength(1));

    const [chat] = spansNamed("chat ");
    expect(chat?.attributes).toMatchObject({
      "gen_ai.usage.input_tokens": 3 + 5758 + 6174,
      "gen_ai.usage.cache_read.input_tokens": 5758,
      "gen_ai.usage.cache_creation.input_tokens": 6174,
    });
  });
});
