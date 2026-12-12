import { describe, expect, it, vi } from "vitest";
import { utf8 } from "../fixtures/codec-vectors";
import { createTestChannel, flushMicrotasks } from "../helpers/channel";
import { sockets, useTestWebSockets } from "../helpers/websocket";
import {
  errorFrame,
  establish,
  fillWriter,
  publishFrame,
  reconnect,
  sentFrames,
  startReconnectAttempt,
  track,
} from "./messaging-helpers";

useTestWebSockets();

describe("rate-limit recovery", () => {
  const rateLimitFrame = (): ArrayBufferLike =>
    errorFrame("RateLimitError", "Rate limit exceeded");

  it("pauses, then resends recent subscriptions before recent publishes", async () => {
    const { channel } = await establish();
    const errors: unknown[] = [];
    channel.events().onError((error) => errors.push(error));
    const chat = channel.segment("chat");
    const lobby = channel.segment("lobby");
    chat.subscribe();
    chat.subscribePresence();
    await lobby.publish({ payload: utf8("a") });
    const socket = sockets.at(-1)!;
    socket.send.mockClear();

    socket.receive(rateLimitFrame());
    const queued = lobby.publish({ payload: utf8("b") });
    await vi.advanceTimersByTimeAsync(999);

    expect(errors).toEqual([
      expect.objectContaining({ type: "RateLimitError" }),
    ]);
    expect(socket.send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await queued;

    // The resend goes out packed in one frame.
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(sockets.at(-1)!.sentCommands()).toEqual([
      "@SUB\n$4\nchat\n",
      "@PRES_SUB\n$4\nchat\n",
      "@PUB\n$5\nlobby\n$11\ngenerated-1\n$1\na\n",
      "@PUB\n$5\nlobby\n$11\ngenerated-2\n$1\nb\n",
    ]);
  });

  it("does not resend a publish the server refused for its size", async () => {
    const { channel } = await establish();
    const errors: unknown[] = [];
    channel.events().onError((error) => errors.push(error));
    const chat = channel.segment("chat");
    await chat.publish({ payload: utf8("big"), messageId: "too-big" });
    await chat.publish({ payload: utf8("ok"), messageId: "fits" });
    const socket = sockets.at(-1)!;
    socket.send.mockClear();

    socket.receive(
      errorFrame(
        "MessageSizeLimitError",
        "Message size limit exceeded; payload size = 3 bytes; size limit = 1 KB",
        "PUB",
        "$7\ntoo-big\n",
      ),
    );
    socket.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sentFrames()).toEqual(["@PUB\n$4\nchat\n$4\nfits\n$2\nok\n"]);
    expect(errors).toEqual([
      expect.objectContaining({
        type: "MessageSizeLimitError",
        subType: "PUB",
        resource: "too-big",
      }),
      expect.objectContaining({ type: "RateLimitError" }),
    ]);
  });

  it("resends a command sent exactly 2 000 ms before the limit, not one sent 2 001 ms before", async () => {
    const { channel, clocks } = await establish();
    const socket = sockets.at(-1)!;
    const chat = channel.segment("chat");
    await chat.publish({ payload: utf8("old") });
    clocks.monotonic += 1;
    await chat.publish({ payload: utf8("edge") });
    clocks.monotonic += 2_000;
    socket.send.mockClear();

    socket.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sentFrames()).toEqual([
      "@PUB\n$4\nchat\n$11\ngenerated-2\n$4\nedge\n",
    ]);
  });

  it("resends a publish byte for byte with its original id, and only once", async () => {
    const { channel } = await establish();
    const socket = sockets.at(-1)!;
    await channel
      .segment("chat")
      .publish({ payload: utf8("x"), messageId: "original-id" });

    const [original] = socket.send.mock.calls[0]!;
    socket.send.mockClear();

    socket.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(1_000);

    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(socket.send.mock.calls[0]![0]).toEqual(original);

    socket.send.mockClear();
    socket.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(31_000);

    expect(socket.send).not.toHaveBeenCalled();
  });

  it("sends one command with the final state for a subscription toggled while paused", async () => {
    const { channel } = await establish();
    const socket = sockets.at(-1)!;
    socket.receive(rateLimitFrame());

    channel.segment("chat").subscribe().cancel();
    channel.segment("chat").subscribe();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n"]);
  });

  it("backs off on consecutive rate limits and starts over after a quiet window", async () => {
    const { channel, clocks } = await establish();
    clocks.randomValue = 1;
    const socket = sockets.at(-1)!;
    channel.segment("chat").subscribe();

    // 1 000 ms plus the reconnect delay for the streak index, which is capped
    // at 30 000 ms. The seventh limit is the first to reach the cap.
    for (const pauseMs of [1_500, 2_000, 3_000, 5_000, 9_000, 17_000, 31_000]) {
      socket.send.mockClear();
      socket.receive(rateLimitFrame());
      await vi.advanceTimersByTimeAsync(pauseMs - 1);
      expect(socket.send).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n"]);
    }

    // Past the last pause and its suspect window, the streak starts over.
    clocks.monotonic += 40_000;
    channel.segment("lobby").subscribe();
    socket.send.mockClear();
    socket.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(1_499);
    expect(socket.send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(sentFrames()).toEqual(["@SUB\n$5\nlobby\n"]);
  });

  it("withdraws a queued publish when its signal aborts", async () => {
    const { channel } = await establish();
    const socket = sockets.at(-1)!;
    socket.receive(rateLimitFrame());
    const controller = new AbortController();

    const pending = channel
      .segment("chat")
      .publish({ payload: utf8("x"), signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toMatchObject({
      code: "Cancelled",
      message: "Publish cancelled by its abort signal before it was sent.",
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("never sends a subscription change ahead of an earlier publish to its segment", async () => {
    const { channel } = await establish();
    const socket = sockets.at(-1)!;
    socket.receive(rateLimitFrame());
    const chat = channel.segment("chat");

    const subscription = chat.subscribe();
    const published = chat.publish({ payload: utf8("x") });
    subscription.cancel();
    await vi.advanceTimersByTimeAsync(1_000);
    await published;

    // The commands for one segment keep their call order.
    expect(sockets.at(-1)!.sentCommands()).toEqual([
      "@PUB\n$4\nchat\n$11\ngenerated-1\n$1\nx\n",
      "@UNSUB\n$4\nchat\n",
    ]);
  });

  // Eight limits in a row, each followed by its resend round: from here on
  // the limit is treated as a used-up quota.
  async function exhaustRateLimit(
    socket: (typeof sockets)[number],
  ): Promise<void> {
    for (let limit = 0; limit < 8; limit += 1) {
      socket.receive(rateLimitFrame());
      await vi.advanceTimersByTimeAsync(31_000);
    }
  } // end function exhaustRateLimit

  it("drops recent publishes and keeps subscriptions for the probe once eight limits in a row have passed", async () => {
    const { channel } = await establish();
    const socket = sockets.at(-1)!;
    channel.segment("chat").subscribe();
    await exhaustRateLimit(socket);
    await channel.segment("lobby").publish({ payload: utf8("x") });

    socket.send.mockClear();
    socket.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(59_999);
    expect(socket.send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n"]);
  });

  it("re-sends dropped subscriptions on a slow probe that doubles after each limit, up to one hour", async () => {
    const { channel } = await establish();
    const socket = sockets.at(-1)!;
    channel.segment("chat").subscribe();
    await exhaustRateLimit(socket);

    const probeDelays = [
      60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000,
      3_600_000,
    ];

    for (const delayMs of probeDelays) {
      socket.send.mockClear();
      socket.receive(rateLimitFrame());
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(socket.send).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n"]);
    }
  });

  it("resends normally again once commands go a window without a limit", async () => {
    const { channel, clocks } = await establish();
    const socket = sockets.at(-1)!;
    channel.segment("chat").subscribe();
    await exhaustRateLimit(socket);
    socket.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(60_000);

    clocks.monotonic += 3_000;
    channel.segment("lobby").subscribe();
    socket.send.mockClear();
    socket.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sentFrames()).toEqual(["@SUB\n$5\nlobby\n"]);
  });

  it("keeps probing across a reconnect instead of starting the resends over", async () => {
    const { channel } = await establish();
    channel.segment("chat").subscribe();
    await exhaustRateLimit(sockets.at(-1)!);
    sockets.at(-1)!.receive(rateLimitFrame());

    sockets.at(-1)!.disconnect();
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    const restored = sockets.at(-1)!;
    restored.open();
    await flushMicrotasks();
    expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n"]);

    restored.send.mockClear();
    restored.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(119_999);
    expect(restored.send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n"]);
  });

  it("holds a subscription change only behind publishes queued before it", async () => {
    const { channel } = await establish();
    const socket = sockets.at(-1)!;
    socket.receive(rateLimitFrame());
    const chat = channel.segment("chat");

    const first = chat.publish({ payload: utf8("1") });
    chat.subscribe();
    const second = chat.publish({ payload: utf8("2") });
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([first, second]);

    expect(sockets.at(-1)!.sentCommands()).toEqual([
      "@PUB\n$4\nchat\n$11\ngenerated-1\n$1\n1\n",
      "@SUB\n$4\nchat\n",
      "@PUB\n$4\nchat\n$11\ngenerated-2\n$1\n2\n",
    ]);
  });

  it("counts one episode when several limit frames report the same burst", async () => {
    const { channel } = await establish();
    const socket = sockets.at(-1)!;
    channel.segment("chat").subscribe();

    // Eight episodes, each reported through two limit frames: still eight
    // resend rounds, not a give-up at four.
    for (let episode = 0; episode < 8; episode += 1) {
      socket.send.mockClear();
      socket.receive(rateLimitFrame());
      socket.receive(rateLimitFrame());
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n"]);
    }

    socket.send.mockClear();
    socket.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(59_999);
    expect(socket.send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n"]);
  });

  it("treats a late report while probing as the quota still exhausted", async () => {
    const { channel, clocks } = await establish();
    const socket = sockets.at(-1)!;
    channel.segment("chat").subscribe();
    await exhaustRateLimit(socket);
    socket.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sentFrames().at(-1)).toBe("@SUB\n$4\nchat\n");

    // The dropped probe's report lands past the suspect window but far
    // inside the confirmation span: probing continues, doubled.
    clocks.monotonic += 2_500;
    socket.send.mockClear();
    socket.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(119_999);
    expect(socket.send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n"]);
  });

  it("ends probing when a limit arrives long after accepted traffic", async () => {
    const { channel, clocks } = await establish();
    const socket = sockets.at(-1)!;
    channel.segment("chat").subscribe();
    await exhaustRateLimit(socket);
    socket.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(60_000);

    // The probe's frames were accepted; a limit far later is a new burst,
    // handled with normal resend rounds again.
    clocks.monotonic += 40_000;
    socket.receive(rateLimitFrame());
    channel.segment("lobby").subscribe();
    socket.send.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sentFrames()).toEqual(["@SUB\n$5\nlobby\n"]);

    socket.receive(rateLimitFrame());
    socket.send.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sentFrames()).toEqual(["@SUB\n$5\nlobby\n"]);
  });

  it("counts a sent presence query as proof the quota returned", async () => {
    const { channel, clocks } = await establish();
    const socket = sockets.at(-1)!;
    channel.segment("chat").subscribe();
    await exhaustRateLimit(socket);
    socket.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(1_000);

    const query = channel
      .segment("chat")
      .presenceList({ page: 1, perPage: 25 });
    query.catch(() => undefined);
    clocks.monotonic += 2_500;
    socket.send.mockClear();
    channel.segment("lobby").subscribe();

    expect(sockets.at(-1)!.sentCommands()).toEqual([
      "@SUB\n$5\nlobby\n",
      "@SUB\n$4\nchat\n",
    ]);
  });

  it("resends at most the last 64 publishes", async () => {
    const { channel } = await establish();
    const socket = sockets.at(-1)!;
    const lobby = channel.segment("lobby");

    for (let index = 1; index <= 65; index += 1) {
      await lobby.publish({ payload: utf8(`${index}`) });
    }

    socket.send.mockClear();

    socket.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(1_000);

    const expected = [];

    for (let index = 2; index <= 65; index += 1) {
      const messageId = `generated-${index}`;
      const body = `${index}`;
      expected.push(
        `@PUB\n$5\nlobby\n$${messageId.length}\n${messageId}\n$${body.length}\n${body}\n`,
      );
    }

    expect(sockets.at(-1)!.sentCommands()).toEqual(expected);
  });

  it("rejects a presence query while sending is paused", async () => {
    const { channel } = await establish();
    sockets.at(-1)!.receive(rateLimitFrame());

    await expect(
      channel.segment("chat").presenceList({ page: 1, perPage: 25 }),
    ).rejects.toMatchObject({
      code: "Backpressure",
      message: "Sending is paused after a rate limit; try again in a moment.",
    });
  });

  it("resends subscriptions restored on reconnect when a rate limit follows", async () => {
    const { channel } = await establish();
    channel.segment("chat").subscribe();
    sockets.at(-1)!.disconnect();
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    const restored = sockets.at(-1)!;
    restored.open();
    await flushMicrotasks();
    restored.send.mockClear();

    restored.receive(rateLimitFrame());
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n"]);
    expect(channel.state).toBe("connected");
  });

  it("replaces the socket when a subscription write fails, then restores it", async () => {
    const { channel } = await establish();
    const errors: unknown[] = [];
    channel.events().onError((error) => errors.push(error));
    const failing = sockets.at(-1)!;
    failing.send.mockImplementation(() => {
      throw new Error("synthetic-secret");
    });

    channel.segment("chat").subscribe();

    expect(channel.state).toBe("reconnecting");
    expect(failing.close).toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    sockets.at(-1)!.open();
    await flushMicrotasks();

    expect(channel.state).toBe("connected");
    expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n"]);
    expect(errors).toEqual([]);
  });
});

describe("publishes across a reconnect", () => {
  it("queues a publish while reconnecting and sends it after the reconnect", async () => {
    const { channel } = await establish();
    sockets.at(-1)!.disconnect();
    expect(channel.state).toBe("reconnecting");

    const published = channel.segment("chat").publish({ payload: utf8("x") });
    const progress = track(published);
    await flushMicrotasks();
    expect(progress.settled).toBe(false);

    await reconnect();
    await published;
    expect(channel.state).toBe("connected");
    expect(sentFrames()).toEqual([publishFrame("chat", "generated-1", "x")]);
  });

  it("sends publishes waiting behind a full writer after the reconnect, in order", async () => {
    const { channel } = await establish();
    fillWriter(sockets.at(-1)!);
    const chat = channel.segment("chat");
    const published = ["a", "b", "c"].map((body) =>
      chat.publish({ payload: utf8(body) }),
    );

    sockets.at(-1)!.disconnect();
    await reconnect();
    await Promise.all(published);

    expect(sockets.at(-1)!.sentCommands()).toEqual([
      publishFrame("chat", "generated-1", "a"),
      publishFrame("chat", "generated-2", "b"),
      publishFrame("chat", "generated-3", "c"),
    ]);
  });

  it("restores every subscription before any queued publish, even an earlier one to the same segment", async () => {
    const { channel } = await establish();
    channel.segment("chat").subscribe();
    channel.segment("news").subscribe();
    channel.segment("lobby").subscribePresence();

    fillWriter(sockets.at(-1)!);
    const beforeDrop = channel.segment("chat").publish({ payload: utf8("a") });
    sockets.at(-1)!.disconnect();
    const duringOutage = channel
      .segment("news")
      .publish({ payload: utf8("b") });

    await reconnect();
    await Promise.all([beforeDrop, duringOutage]);

    expect(sockets.at(-1)!.sentCommands()).toEqual([
      "@SUB\n$4\nchat\n",
      "@SUB\n$4\nnews\n",
      "@PRES_SUB\n$5\nlobby\n",
      publishFrame("chat", "generated-1", "a"),
      publishFrame("news", "generated-2", "b"),
    ]);
  });

  it("refuses a publish while reconnecting with Backpressure when the queue is full", async () => {
    const { channel } = await establish(
      createTestChannel({ publishQueueSize: 1 }),
    );

    sockets.at(-1)!.disconnect();
    const chat = channel.segment("chat");
    const queued = chat.publish({ payload: utf8("a") });

    await expect(chat.publish({ payload: utf8("b") })).rejects.toMatchObject({
      code: "Backpressure",
      message:
        "The publish queue is full (size 1). Retry once some publishes have gone out.",
    });

    await reconnect();
    await queued;
    expect(sentFrames()).toEqual([publishFrame("chat", "generated-1", "a")]);
  });

  it("keeps the queue through a failed attempt and sends it on the next one", async () => {
    const { channel } = await establish();
    sockets.at(-1)!.disconnect();
    const published = channel.segment("chat").publish({ payload: utf8("x") });
    const progress = track(published);

    (await startReconnectAttempt()).fail();
    await flushMicrotasks();
    expect(channel.state).toBe("reconnecting");
    expect(progress.settled).toBe(false);

    await reconnect();
    await published;
    expect(sentFrames()).toEqual([publishFrame("chat", "generated-1", "x")]);
  });

  it("rejects each queued publish with the terminal error when the retries run out", async () => {
    const { channel } = await establish(
      createTestChannel({ maximumReconnectAttempts: 1 }),
    );

    const errors: unknown[] = [];
    channel.events().onError((error) => errors.push(error));
    sockets.at(-1)!.disconnect();
    const chat = channel.segment("chat");
    const outcomes = ["a", "b"].map((body) =>
      chat.publish({ payload: utf8(body) }).catch((error: unknown) => error),
    );

    (await startReconnectAttempt()).fail();
    await flushMicrotasks();

    expect(channel.state).toBe("failed");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "Transport" });

    for (const outcome of await Promise.all(outcomes)) {
      expect(outcome).toBe(errors[0]);
    }
  });

  it("rejects queued publishes with Cancelled when closed while reconnecting", async () => {
    const { channel } = await establish();
    sockets.at(-1)!.disconnect();
    const published = channel.segment("chat").publish({ payload: utf8("x") });

    await channel.close();

    await expect(published).rejects.toMatchObject({
      code: "Cancelled",
      message: "Channel closed before the publish was sent.",
    });
  });

  it("starts an explicit connect after failed with an empty queue", async () => {
    const { channel } = await establish(
      createTestChannel({ maximumReconnectAttempts: 1 }),
    );

    sockets.at(-1)!.disconnect();
    const published = channel
      .segment("chat")
      .publish({ payload: utf8("x") })
      .catch(() => undefined);

    (await startReconnectAttempt()).fail();
    await flushMicrotasks();
    await published;
    expect(channel.state).toBe("failed");

    const connecting = channel.connect();
    await flushMicrotasks();
    sockets.at(-1)!.open();
    await connecting;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sentFrames()).toEqual([]);
  });

  it("never resends a publish the previous socket was given", async () => {
    const { channel } = await establish();
    await channel.segment("chat").publish({ payload: utf8("x") });
    expect(sentFrames()).toEqual([publishFrame("chat", "generated-1", "x")]);

    sockets.at(-1)!.disconnect();
    await reconnect();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(sentFrames()).toEqual([]);
  });

  it("withdraws a publish queued while reconnecting when its signal aborts", async () => {
    const { channel } = await establish();
    sockets.at(-1)!.disconnect();
    const controller = new AbortController();
    const published = channel
      .segment("chat")
      .publish({ payload: utf8("x"), signal: controller.signal });

    controller.abort();

    await expect(published).rejects.toMatchObject({
      code: "Cancelled",
      message: "Publish cancelled by its abort signal before it was sent.",
    });

    await reconnect();
    expect(sentFrames()).toEqual([]);
  });
});
