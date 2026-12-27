import type { MotokoSession } from "@chia1104/motoko-core";
import { defineAgent } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";
import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";
import * as z from "zod";

import { sessionEvents, startAgentSession } from "@chia/test/fixtures/agent";

import { branchSnapshot, historyUpTo } from "../src/history.ts";
import { defineAgentTool } from "../src/tools.ts";

const search = defineAgentTool({
  name: "search",
  description: "Search.",
  label: "Search",
  tier: "read",
  parameters: z.object({ q: z.string() }),
  execute: ({ q }) => Promise.resolve({ text: `Found ${q}` }),
});
const agent = defineAgent({ kind: "test", instructions: "", tools: [search] });

const ask = async (session: MotokoSession, text: string) => {
  const { submissionId } = await session.submit({ text, requestId: text });
  await session.wait(submissionId);
};

const twoTurns = async () => {
  const fixture = await startAgentSession(agent, {});
  fixture.faux.setResponses([
    fauxAssistantMessage(
      [
        { type: "text", text: "Looking." },
        fauxToolCall("search", { q: "a" }, { id: "1" }),
      ],
      { stopReason: "toolUse" }
    ),
    fauxAssistantMessage("First answer."),
    fauxAssistantMessage("Second answer."),
  ]);
  await ask(fixture.session, "one");
  await ask(fixture.session, "two");
  const events = await sessionEvents(fixture.session);
  const snapshot = await fixture.instance.export();
  const [session] = snapshot.sessions;
  if (!session) throw new Error("Nothing exported");
  return { events, snapshot, session };
};

const messageIdOf = (
  events: Awaited<ReturnType<typeof sessionEvents>>,
  text: string
) => {
  const item = foldEvents(events).items.find(
    (candidate) =>
      (candidate.kind === "user" || candidate.kind === "assistant") &&
      candidate.text === text
  );
  if (item?.kind !== "user" && item?.kind !== "assistant") {
    throw new Error(`No message "${text}"`);
  }
  return item.messageId;
};

describe("historyUpTo", () => {
  it("stops before a user message", async () => {
    const { events, session } = await twoTurns();

    const cut = historyUpTo(
      session.history,
      events,
      messageIdOf(events, "two")
    );

    expect(cut?.map((entry) => entry.type)).toEqual([
      "user",
      "assistant",
      "result",
      "assistant",
      "end",
    ]);
  });

  it("keeps a reply with its calls' results and settles the run there", async () => {
    const { events, session, snapshot } = await twoTurns();
    const cut = historyUpTo(
      session.history,
      events,
      messageIdOf(events, "Looking.")
    );
    expect(cut?.map((entry) => entry.type)).toEqual([
      "user",
      "assistant",
      "result",
      "end",
    ]);

    // The snapshot has to be one a runtime takes, and the branch has to run on.
    const branch = await startAgentSession(agent, {});
    await branch.session.delete();
    const { sessionIds } = await branch.instance.import(
      branchSnapshot(snapshot, session, cut ?? [])
    );
    const carried = branch.instance.session(Object.values(sessionIds)[0] ?? "");
    branch.faux.setResponses([fauxAssistantMessage("Carried on.")]);
    await ask(carried, "three");
    const texts = foldEvents(await sessionEvents(carried)).items.flatMap(
      (item) =>
        item.kind === "user" || item.kind === "assistant" ? [item.text] : []
    );
    expect(texts).toEqual(["one", "Looking.", "three", "Carried on."]);
    expect((await carried.usage()).models).toHaveProperty("faux/test-model");
  });

  it("finds nothing for a message of another session", async () => {
    const { events, session } = await twoTurns();
    expect(historyUpTo(session.history, events, "nope")).toBeUndefined();
  });
});
