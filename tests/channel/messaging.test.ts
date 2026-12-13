import { describe, expect, it, vi } from "vitest";
import { Segment } from "../../src/segment";
import { ConfigurationError } from "../../src/errors";
import { utf8 } from "../fixtures/codec-vectors";
import { createTestChannel, flushMicrotasks } from "../helpers/channel";
import {
  sockets,
  useTestWebSockets,
  type TestWebSocket,
} from "../helpers/websocket";
import {
  establish,
  sentFrames,
  startReconnectAttempt,
} from "./messaging-helpers";

useTestWebSockets();

describe("segment proxies", () => {
  it("creates side-effect-free stateless proxies", async () => {
    const { channel } = await establish();
    const first = channel.segment("chat");
    const second = channel.segment("chat");

    expect(first).toBeInstanceOf(Segment);
    expect(first).not.toBe(second);
    expect(first.segmentId).toBe("chat");
    expect(channel.defaultSegment().segmentId).toBe("default");
    expect(sockets.at(-1)!.send).not.toHaveBeenCalled();
  });

  // undefined stands in for an untyped caller that omits the id.
  it.each(["", "bad\nid", "bad\rid", "\ud800", undefined])(
    "rejects invalid segment identifiers %#",
    async (identifier) => {
      const { channel } = createTestChannel();
      expect(() => channel.segment(identifier as string)).toThrow(
        ConfigurationError,
      );
    },
  );

  it("shares one interest count across instances of a segment", async () => {
    const { channel } = await establish();
    const first = channel.segment("chat").subscribe();
    const second = channel.segment("chat").subscribe();
    expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n"]);

    first.cancel();
    first.cancel();
    expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n"]);

    second.cancel();
    expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n", "@UNSUB\n$4\nchat\n"]);
  });

  it("multiplexes segments over one socket; another channel opens another", async () => {
    const { channel } = await establish();
    channel.segment("alpha").subscribe();
    channel.segment("beta").subscribe();
    await channel.segment("gamma").publish({ payload: utf8("x") });
    expect(sockets).toHaveLength(1);
    expect(sentFrames()).toHaveLength(3);

    await establish(createTestChannel({ channelReference: "room-2" }));
    expect(sockets).toHaveLength(2);
  });

  it("never sends SUB or UNSUB for the default segment", async () => {
    const { channel } = await establish();
    const membership = channel.defaultSegment().subscribe();
    membership.cancel();
    expect(sockets.at(-1)!.send).not.toHaveBeenCalled();
  });
});

describe("publish", () => {
  it("resolves on local acceptance with exact bytes and a generated id", async () => {
    const { channel } = await establish();
    await channel.defaultSegment().publish({ payload: utf8("hi") });
    await channel
      .segment("chat")
      .publish({ payload: utf8("yo"), messageId: "m-1" });

    expect(sentFrames()).toEqual([
      "@PUB\n$7\ndefault\n$11\ngenerated-1\n$2\nhi\n",
      "@PUB\n$4\nchat\n$3\nm-1\n$2\nyo\n",
    ]);
  });

  it("rejects a publish before the first connect, during it, after failed and after close", async () => {
    vi.useFakeTimers();
    const setup = createTestChannel({ maximumReconnectAttempts: 1 });
    const segment = setup.channel.segment("chat");
    const notConnected = (state: string) => ({
      code: "NotConnected",
      message: `Channel is not connected; it is ${state}.`,
    });

    await expect(segment.publish({ payload: utf8("x") })).rejects.toMatchObject(
      notConnected("idle"),
    );

    const connecting = setup.channel.connect();
    await expect(segment.publish({ payload: utf8("x") })).rejects.toMatchObject(
      notConnected("connecting"),
    );

    await flushMicrotasks();
    sockets.at(-1)!.open();
    await connecting;
    sockets.at(-1)!.disconnect();
    (await startReconnectAttempt()).fail();
    await flushMicrotasks();
    expect(setup.channel.state).toBe("failed");
    await expect(segment.publish({ payload: utf8("x") })).rejects.toMatchObject(
      notConnected("failed"),
    );

    await setup.channel.close();
    await expect(segment.publish({ payload: utf8("x") })).rejects.toMatchObject(
      notConnected("closed"),
    );

    for (const socket of sockets) expect(socket.send).not.toHaveBeenCalled();
  });

  it("rejects a pre-aborted signal and invalid options before writing", async () => {
    const { channel } = await establish();
    const controller = new AbortController();
    controller.abort();
    await expect(
      channel
        .defaultSegment()
        .publish({ payload: utf8("x"), signal: controller.signal }),
    ).rejects.toMatchObject({ code: "Cancelled" });

    await expect(
      channel.defaultSegment().publish({ payload: utf8("x"), messageId: "" }),
    ).rejects.toBeInstanceOf(ConfigurationError);

    await expect(
      channel
        .defaultSegment()
        .publish({ payload: new Uint8Array(2 * 1024 * 1024) }),
    ).rejects.toThrow("Encoded command exceeds 2 MiB.");
    expect(sockets.at(-1)!.send).not.toHaveBeenCalled();

    await channel.defaultSegment().publish({ payload: new Uint8Array(0) });
    expect(sentFrames()).toEqual([
      "@PUB\n$7\ndefault\n$11\ngenerated-2\n$0\n\n",
    ]);
  });

  it("sends your own id unchanged, as a bulk string, from one character", async () => {
    const { channel } = await establish();
    const lobby = channel.defaultSegment();

    await lobby.publish({ payload: utf8("x"), messageId: "a" });
    await lobby.publish({
      payload: utf8("y"),
      messageId: "order-1042:shipped é",
    });

    expect(sentFrames()).toEqual([
      "@PUB\n$7\ndefault\n$1\na\n$1\nx\n",
      "@PUB\n$7\ndefault\n$21\norder-1042:shipped é\n$1\ny\n",
    ]);
  });

  it("refuses your own id when it is empty or has a line break, and writes nothing", async () => {
    const { channel } = await establish();
    const lobby = channel.defaultSegment();

    const refusals: Array<[string, string]> = [
      ["", "Invalid command. messageId: Must not be empty."],
      [
        "a\nb",
        "Invalid command. messageId: Must not contain CR, LF or unpaired UTF-16 surrogates.",
      ],
      [
        "a\rb",
        "Invalid command. messageId: Must not contain CR, LF or unpaired UTF-16 surrogates.",
      ],
    ];

    for (const [messageId, message] of refusals) {
      await expect(
        lobby.publish({ payload: utf8("x"), messageId }),
      ).rejects.toThrow(new ConfigurationError(message));
    }

    // Nothing was written; the control publish is the first frame.
    await lobby.publish({ payload: utf8("x"), messageId: "control" });
    expect(sentFrames()).toEqual(["@PUB\n$7\ndefault\n$7\ncontrol\n$1\nx\n"]);
  });

  it("queues publishes behind a full writer and sends them once it drains", async () => {
    const { channel } = await establish();
    const socket = sockets.at(-1)!;
    socket.send.mockImplementation(() => {
      socket.bufferedAmount += 1;
    });

    const lobby = channel.defaultSegment();

    for (let index = 0; index < 64; index += 1) {
      await lobby.publish({ payload: utf8("x") });
    }

    const queued = Array.from({ length: 64 }, () =>
      lobby.publish({ payload: utf8("x") }),
    );
    await expect(lobby.publish({ payload: utf8("x") })).rejects.toMatchObject({
      code: "Backpressure",
      message:
        "The publish queue is full (size 64). Retry once some publishes have gone out.",
    });
    expect(socket.send).toHaveBeenCalledTimes(64);

    socket.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all(queued);

    // The 64 that waited go out as 4 frames of 16.
    expect(socket.send).toHaveBeenCalledTimes(68);
    expect(socket.sentCommands()).toHaveLength(128);
    expect(channel.state).toBe("connected");
  });

  it("maps a native send failure to DeliveryUnknown and stays connected", async () => {
    const { channel } = await establish();
    const errors: unknown[] = [];
    channel.events().onError((error) => errors.push(error));
    sockets.at(-1)!.send.mockImplementation(() => {
      throw new Error("synthetic-secret");
    });

    await expect(
      channel.defaultSegment().publish({ payload: utf8("x") }),
    ).rejects.toMatchObject({ code: "DeliveryUnknown" });
    expect(channel.state).toBe("connected");
    expect(errors).toEqual([]);
  });
});

describe("batching", () => {
  // A full socket buffer makes the writer hold every command until release.
  async function establishHeld() {
    const setup = await establish();
    const socket = sockets.at(-1)!;
    socket.bufferedAmount = 2 * 1024 * 1024;

    return { ...setup, socket };
  } // end function establishHeld

  async function release(socket: TestWebSocket): Promise<void> {
    socket.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(50);
  } // end function release

  function publishCommand(messageId: string, payload: string): string {
    return `@PUB\n$4\nchat\n$${messageId.length}\n${messageId}\n$${payload.length}\n${payload}\n`;
  } // end function publishCommand

  it("sends the commands waiting for the writer as one array, in order", async () => {
    const { channel, socket } = await establishHeld();
    const chat = channel.segment("chat");
    chat.subscribe();
    const published = [
      chat.publish({ payload: utf8("m1"), messageId: "id-1" }),
      chat.publish({ payload: utf8("m2"), messageId: "id-2" }),
    ];
    expect(socket.send).not.toHaveBeenCalled();

    await release(socket);
    await Promise.all(published);

    expect(sentFrames()).toEqual([
      "*3\n@SUB\n$4\nchat\n" +
        publishCommand("id-1", "m1") +
        publishCommand("id-2", "m2"),
    ]);
  });

  it("sends a single waiting command without an array header", async () => {
    const { channel, socket } = await establishHeld();
    const published = channel
      .segment("chat")
      .publish({ payload: utf8("x"), messageId: "id-1" });

    await release(socket);
    await published;

    expect(sentFrames()).toEqual([publishCommand("id-1", "x")]);
  });

  it("packs at most 16 commands into one frame", async () => {
    const { channel, socket } = await establishHeld();
    const identifiers = Array.from({ length: 17 }, (_, index) => `m-${index}`);
    const published = identifiers.map((messageId) =>
      channel.segment("chat").publish({ payload: utf8("x"), messageId }),
    );

    await release(socket);
    await Promise.all(published);

    const frames = sentFrames();
    expect(frames).toHaveLength(2);
    expect(frames[0]!.startsWith("*16\n@PUB")).toBe(true);
    expect(frames[1]).toBe(publishCommand("m-16", "x"));
    expect(socket.sentCommands()).toEqual(
      identifiers.map((messageId) => publishCommand(messageId, "x")),
    );
  });

  it("packs commands up to 64 KiB with the array header, and no further", async () => {
    // A publish here is 26 bytes of framing plus its payload, so `*2\n` and
    // payloads of 32 740 and 32 741 bytes make exactly 65 536.
    const { channel, socket } = await establishHeld();
    const chat = channel.segment("chat");
    const fits = [
      chat.publish({ payload: new Uint8Array(32_740), messageId: "a" }),
      chat.publish({ payload: new Uint8Array(32_741), messageId: "b" }),
    ];

    await release(socket);
    await Promise.all(fits);

    expect(socket.send).toHaveBeenCalledTimes(1);
    expect((socket.send.mock.calls[0]![0] as Uint8Array).byteLength).toBe(
      65_536,
    );

    socket.bufferedAmount = 2 * 1024 * 1024;
    const overflows = [
      chat.publish({ payload: new Uint8Array(32_740), messageId: "c" }),
      chat.publish({ payload: new Uint8Array(32_742), messageId: "d" }),
    ];

    await release(socket);
    await Promise.all(overflows);

    expect(socket.send).toHaveBeenCalledTimes(3);
    expect(
      sentFrames()
        .slice(1)
        .map((frame) => frame.slice(0, 4)),
    ).toEqual(["@PUB", "@PUB"]);
  });

  it("sends a command larger than 64 KiB alone", async () => {
    const { channel, socket } = await establishHeld();
    const chat = channel.segment("chat");
    const published = [
      chat.publish({ payload: utf8("x"), messageId: "a" }),
      chat.publish({ payload: new Uint8Array(70 * 1024), messageId: "b" }),
      chat.publish({ payload: utf8("x"), messageId: "c" }),
    ];

    await release(socket);
    await Promise.all(published);

    const frames = sentFrames();
    expect(frames).toHaveLength(3);
    expect(frames[0]).toBe(publishCommand("a", "x"));
    expect(frames[1]!.startsWith("@PUB\n$4\nchat\n$1\nb\n$71680\n")).toBe(true);
    expect(frames[2]).toBe(publishCommand("c", "x"));
  });

  it("fails every publish in a frame the socket refuses with DeliveryUnknown", async () => {
    const { channel, socket } = await establishHeld();
    const published = ["a", "b", "c"].map((messageId) =>
      channel.segment("chat").publish({ payload: utf8("x"), messageId }),
    );
    const outcomes = Promise.allSettled(published);
    socket.send.mockImplementation(() => {
      throw new Error("synthetic-secret");
    });

    await release(socket);

    expect(await outcomes).toEqual(
      Array.from({ length: 3 }, () => ({
        status: "rejected",
        reason: expect.objectContaining({ code: "DeliveryUnknown" }),
      })),
    );
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(channel.state).toBe("connected");
  });

  it("reconnects when a refused frame carried a subscription change", async () => {
    const { channel, socket } = await establishHeld();
    channel.segment("chat").subscribe();
    const published = channel
      .segment("lobby")
      .publish({ payload: utf8("x"), messageId: "a" });
    const outcome = Promise.allSettled([published]);
    socket.send.mockImplementation(() => {
      throw new Error("synthetic-secret");
    });

    await release(socket);

    expect(await outcome).toEqual([
      {
        status: "rejected",
        reason: expect.objectContaining({ code: "DeliveryUnknown" }),
      },
    ]);
    expect(channel.state).toBe("reconnecting");
  });

  it("takes a cancelled publish out before the next frame is packed", async () => {
    const { channel, socket } = await establishHeld();
    const chat = channel.segment("chat");
    const controller = new AbortController();
    const first = chat.publish({ payload: utf8("x"), messageId: "a" });
    const cancelled = chat.publish({
      payload: utf8("x"),
      messageId: "b",
      signal: controller.signal,
    });
    const last = chat.publish({ payload: utf8("x"), messageId: "c" });

    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ code: "Cancelled" });

    await release(socket);
    await Promise.all([first, last]);

    expect(sentFrames()).toEqual([
      "*2\n" + publishCommand("a", "x") + publishCommand("c", "x"),
    ]);
  });
});

describe("subscriptions and flush", () => {
  it("flushes registered interests on connect in registration order", async () => {
    const setup = createTestChannel();
    setup.channel.segment("beta").subscribe();
    setup.channel.segment("alpha").subscribe();
    setup.channel.defaultSegment().subscribe();

    await establish(setup);
    expect(sockets.at(-1)!.sentCommands()).toEqual([
      "@SUB\n$4\nbeta\n",
      "@SUB\n$5\nalpha\n",
    ]);
  });

  it("reflushes interests after reconnect and skips cancelled ones", async () => {
    const setup = await establish();
    setup.channel.segment("chat").subscribe();
    const dropped = setup.channel.segment("gone").subscribe();

    sockets.at(-1)!.disconnect();
    dropped.cancel(); // disconnected: no UNSUB, absent from the next flush
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    sockets.at(-1)!.open();
    await flushMicrotasks();

    expect(setup.channel.state).toBe("connected");
    expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n"]);
  });

  it("sends a subscription queued behind a full writer ahead of publishes", async () => {
    const { channel } = await establish();
    const errors: unknown[] = [];
    channel.events().onError((error) => errors.push(error));
    const socket = sockets.at(-1)!;
    socket.send.mockImplementation(() => {
      socket.bufferedAmount += 1;
    });
    for (let index = 0; index < 64; index += 1) {
      await channel.defaultSegment().publish({ payload: utf8("x") });
    }

    const queuedPublish = channel
      .segment("lobby")
      .publish({ payload: utf8("y") });
    channel.segment("chat").subscribe();
    expect(socket.send).toHaveBeenCalledTimes(64);

    socket.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(50);
    await queuedPublish;

    expect(sockets.at(-1)!.sentCommands().slice(64)).toEqual([
      "@SUB\n$4\nchat\n",
      "@PUB\n$5\nlobby\n$12\ngenerated-65\n$1\ny\n",
    ]);
    expect(channel.state).toBe("connected");
    expect(errors).toEqual([]);
  });

  it("restores more than 64 subscriptions on connect as the writer drains", async () => {
    const setup = createTestChannel();

    for (let index = 0; index < 65; index += 1) {
      setup.channel.segment(`segment-${index}`).subscribe();
    }

    vi.useFakeTimers();
    const pending = setup.channel.connect();
    await flushMicrotasks();
    const socket = sockets.at(-1)!;
    socket.send.mockImplementation(() => {
      socket.bufferedAmount += 1;
    });
    socket.open();
    await pending;

    // 4 frames of 16 fill the writer's 64 commands.
    expect(setup.channel.state).toBe("connected");
    expect(socket.send).toHaveBeenCalledTimes(4);
    expect(socket.sentCommands()).toHaveLength(64);

    socket.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(50);

    expect(socket.send).toHaveBeenCalledTimes(5);
    expect(sentFrames().at(-1)).toBe("@SUB\n$10\nsegment-64\n");
  });

  it("carries nothing from a failed connect into the next one", async () => {
    const setup = createTestChannel();
    const subscription = setup.channel.segment("chat").subscribe();

    vi.useFakeTimers();
    const failed = setup.channel.connect();
    const rejection = expect(failed).rejects.toMatchObject({
      code: "Transport",
    });
    await flushMicrotasks();
    sockets.at(-1)!.send.mockImplementation(() => {
      throw new Error("synthetic-secret");
    });
    sockets.at(-1)!.open();
    await rejection;
    expect(setup.channel.state).toBe("failed");

    subscription.cancel();
    const retried = setup.channel.connect();
    await flushMicrotasks();
    sockets.at(-1)!.open();
    await retried;
    setup.channel.segment("lobby").subscribe();

    expect(sentFrames()).toEqual(["@SUB\n$5\nlobby\n"]);
  });

  it("puts nothing on the wire for a listener alone", async () => {
    const { channel } = await establish();
    channel.segment("chat").onMessage(() => undefined);
    channel.events().onMessage(() => undefined);

    expect(sockets.at(-1)!.send).not.toHaveBeenCalled();
  });

  it("rejects subscribe on a closed channel", async () => {
    const { channel } = createTestChannel();
    await channel.close();
    expect(() => channel.segment("chat").subscribe()).toThrow(
      "Channel is closed; create a new one with client.channel().",
    );
  });
});
