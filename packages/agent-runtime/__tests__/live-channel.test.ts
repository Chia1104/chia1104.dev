import type { LiveNotice } from "@chia1104/motoko-durable";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPostgresLiveChannel } from "../src/live-channel.ts";

const listenChannel = vi.hoisted(() => vi.fn());
vi.mock("@chia/db/listen", () => ({ listenChannel }));

const delta = (text: string): LiveNotice => ({
  type: "live",
  head: 1,
  event: {
    type: "assistant:delta",
    messageId: "m",
    channel: "text",
    delta: text,
  },
});

/** A database whose NOTIFY waits for `release`, and reaches the listener as Postgres would. */
const start = () => {
  const payloads: string[] = [];
  const releases: (() => void)[] = [];
  const channel = createPostgresLiveChannel({
    query: (_text, [, payload = ""]) =>
      new Promise<{ rowCount: number }>((resolve) => {
        payloads.push(payload);
        releases.push(() => {
          listenChannel.mock.calls.at(-1)?.[2](payload);
          resolve({ rowCount: 1 });
        });
      }),
  });
  channel.listen("postgres://test", new AbortController().signal);
  const release = async () => {
    releases.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { channel, payloads, release };
};

beforeEach(() => listenChannel.mockReset());

describe("createPostgresLiveChannel", () => {
  it("delivers notices in the order they were published, batching behind the one in flight", async () => {
    const { channel, payloads, release } = start();
    const heard: LiveNotice[] = [];
    channel.subscribe("a", (notice) => heard.push(notice));

    void channel.publish("a", delta("1"));
    void channel.publish("a", delta("2"));
    void channel.publish("b", delta("other"));
    void channel.publish("a", { type: "changed" });
    await release();
    await release();

    expect(payloads).toHaveLength(2);
    expect(heard).toEqual([delta("1"), delta("2"), { type: "changed" }]);
  });

  it("keeps every payload under what Postgres takes, and drops a live event that cannot fit", async () => {
    const { channel, payloads, release } = start();
    void channel.publish("a", delta("first"));
    for (let index = 0; index < 5; index++) {
      void channel.publish("a", delta("x".repeat(3_000)));
    }
    void channel.publish("a", delta("y".repeat(9_000)));
    for (let index = 0; index < 6; index++) await release();

    expect(payloads.every((payload) => payload.length < 8_000)).toBe(true);
    expect(payloads.join("")).not.toContain("yyy");
    expect(payloads.join("").match(/x{3000}/g)).toHaveLength(5);
  });

  it("hears nothing after it unsubscribed", async () => {
    const { channel, release } = start();
    const heard: LiveNotice[] = [];
    await channel.subscribe("a", (notice) => heard.push(notice))();
    void channel.publish("a", { type: "changed" });
    await release();
    expect(heard).toEqual([]);
  });

  it("has every reader read the store again once the connection is back", () => {
    const { channel } = start();
    const heard: LiveNotice[] = [];
    channel.subscribe("a", (notice) => heard.push(notice));
    listenChannel.mock.calls.at(-1)?.[3].onConnect();
    expect(heard).toEqual([{ type: "changed" }]);
  });

  it("ignores a payload that is not its own", () => {
    const { channel } = start();
    const heard: LiveNotice[] = [];
    channel.subscribe("a", (notice) => heard.push(notice));
    const onNotice = listenChannel.mock.calls.at(-1)?.[2];
    onNotice("not json");
    onNotice(JSON.stringify([{ topic: "a", notice: { type: "?" } }]));
    expect(heard).toEqual([]);
  });
});
