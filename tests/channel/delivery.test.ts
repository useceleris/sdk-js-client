import { describe, expect, it, vi } from "vitest";
import { ServerError } from "../../src/errors";
import { utf8 } from "../fixtures/codec-vectors";
import { flushMicrotasks, messageFrame } from "../helpers/channel";
import { sockets, useTestWebSockets } from "../helpers/websocket";
import { errorFrame, establish, sentFrames } from "./messaging-helpers";

useTestWebSockets();

describe("delivery and dedup", () => {
  it("routes messages to their segment's listeners only", async () => {
    const { channel } = await establish();
    const chatMessages: string[] = [];
    const lobbyMessages: string[] = [];
    channel
      .segment("chat")
      .onMessage((_payload, metadata) => chatMessages.push(metadata.messageId));

    channel
      .defaultSegment()
      .onMessage((_payload, metadata) =>
        lobbyMessages.push(metadata.messageId),
      );

    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "hi"));
    sockets.at(-1)!.receive(messageFrame("default", "id-2", "yo"));
    sockets.at(-1)!.receive(messageFrame("other", "id-3", "no"));

    expect(chatMessages).toEqual(["id-1"]);
    expect(lobbyMessages).toEqual(["id-2"]);
  });

  it("delivers to every listener across proxy instances and preserves fields", async () => {
    const { channel } = await establish();
    const seen: unknown[] = [];
    channel
      .segment("chat")
      .onMessage((payload, metadata) => seen.push({ payload, ...metadata }));

    channel
      .segment("chat")
      .onMessage((payload, metadata) => seen.push({ payload, ...metadata }));

    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "hi"));
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual({
      tokenReference: "user",
      segmentId: "chat",
      messageId: "id-1",
      timestamp: 1n,
      payload: utf8("hi"),
    });
  });

  it("deduplicates by id, recording ids even without listeners", async () => {
    const { channel } = await establish();
    const delivered: string[] = [];

    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "hi"));
    channel
      .segment("chat")
      .onMessage((_payload, metadata) => delivered.push(metadata.messageId));
    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "hi"));
    sockets.at(-1)!.receive(messageFrame("chat", "id-2", "hi"));
    sockets.at(-1)!.receive(messageFrame("chat", "id-2", "hi"));

    expect(delivered).toEqual(["id-2"]);
  });

  it("keeps the window across reconnect and clears it on a fresh connect", async () => {
    const setup = await establish();
    const delivered: string[] = [];
    setup.channel
      .segment("chat")
      .onMessage((_payload, metadata) => delivered.push(metadata.messageId));
    setup.channel.segment("chat").subscribe();

    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "x"));
    sockets.at(-1)!.disconnect();
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    sockets.at(-1)!.open();
    await flushMicrotasks();
    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "x"));
    expect(delivered).toEqual(["id-1"]);

    await setup.channel.close();
    const fresh = await establish();
    const redelivered: string[] = [];
    fresh.channel
      .segment("chat")
      .onMessage((_payload, metadata) => redelivered.push(metadata.messageId));
    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "x"));
    expect(redelivered).toEqual(["id-1"]);
  });

  it("drops a null-id message without dropping the connection (REV-01)", async () => {
    const { channel } = await establish();
    const errors: unknown[] = [];
    const delivered: string[] = [];
    channel.events().onError((error) => errors.push(error));
    channel
      .segment("chat")
      .onMessage((_payload, metadata) => delivered.push(metadata.messageId));

    sockets.at(-1)!.receive(messageFrame("chat", null, "x"));

    expect(delivered).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      name: "ProtocolError",
      message:
        "Server message is missing its identifier. Field: messageId, byte offset 0.",
    });
    // The message is undeliverable because it cannot be deduplicated, but
    // that is one frame's problem, not the connection's (DECODE-01).
    expect(channel.state).toBe("connected");
    expect(sockets.at(-1)!.close).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("skips an internal node command without reporting it", async () => {
    const { channel } = await establish();
    const errors: unknown[] = [];
    const delivered: string[] = [];
    const states: string[] = [];
    channel.events().onError((error) => errors.push(error));
    channel.events().onStateChange((state) => states.push(state));
    channel
      .segment("chat")
      .onMessage((_payload, metadata) => delivered.push(metadata.messageId));

    sockets.at(-1)!.receive(utf8("@NODE_PUB\n+node-1\n$4\nbody\n").buffer);
    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "x"));

    expect(errors).toEqual([]);
    expect(states).toEqual([]);
    expect(delivered).toEqual(["id-1"]);
  });

  it("ignores server notices and reports error frames while staying connected", async () => {
    const { channel } = await establish();
    const errors: unknown[] = [];
    const delivered: string[] = [];
    channel.events().onError((error) => errors.push(error));
    channel
      .segment("chat")
      .onMessage((_payload, metadata) => delivered.push(metadata.messageId));

    // The server greets every connect with untagged prose notices.
    sockets
      .at(-1)!
      .receive(
        utf8('@SERVER_MSG\n:1\n$29\nSuccessfully connected to "x"\n').buffer,
      );
    sockets.at(-1)!.receive(errorFrame("RateLimitError", "slow down"));
    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "x"));

    // The server's own fields reach the consumer (ERR-01).
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ServerError);
    expect(errors[0]).toMatchObject({
      type: "RateLimitError",
      subType: null,
      message: "slow down",
      resource: null,
    });
    expect(channel.state).toBe("connected");
    expect(delivered).toEqual(["id-1"]);
  });

  it("reports a permission denial with the command and segment it names", async () => {
    const { channel } = await establish();
    const errors: unknown[] = [];
    const delivered: string[] = [];
    channel.events().onError((error) => errors.push(error));
    channel
      .segment("chat")
      .onMessage((_payload, metadata) => delivered.push(metadata.messageId));

    // A denied publish resolves locally; the error arrives afterwards.
    await channel.segment("chat").publish({ payload: utf8("x") });
    sockets
      .at(-1)!
      .receive(
        errorFrame("PermissionDeniedError", "denied", "PUB", "$4\nchat\n"),
      );
    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "x"));

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      type: "PermissionDeniedError",
      subType: "PUB",
      message: "denied",
      resource: "chat",
    });
    expect(channel.state).toBe("connected");
    expect(delivered).toEqual(["id-1"]);
  });

  it.each([
    "ParserError",
    "SendError",
    "PermissionDeniedError",
    "RateLimitError",
    "MessageSizeLimitError",
    "InternalError",
    // A type a newer server adds still reaches the consumer.
    "SomeFutureError",
  ])("surfaces a %s frame with every field", async (type) => {
    const { channel } = await establish();
    const errors: unknown[] = [];

    channel.events().onError((error) => errors.push(error));
    sockets
      .at(-1)!
      .receive(errorFrame(type, "what happened", "SUB", "*2\n+a\n:7\n"));

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ServerError);
    expect(errors[0]).toMatchObject({
      type,
      subType: "SUB",
      message: "what happened",
      resource: ["a", 7n],
    });
    expect(channel.state).toBe("connected");
  });

  it("surfaces the server's message-size rejection exactly as sent", async () => {
    const { channel } = await establish();
    const errors: unknown[] = [];
    const message =
      "Message size limit exceeded; payload size = 65537 bytes; size limit = 64 KB";

    channel.events().onError((error) => errors.push(error));
    sockets.at(-1)!.receive(errorFrame("MessageSizeLimitError", message));

    expect(errors[0]).toMatchObject({ type: "MessageSizeLimitError", message });
  });

  it("never throws while delivering a malformed server message", async () => {
    const { channel } = await establish();
    const errors: unknown[] = [];
    const frame = new Uint8Array([
      ...utf8("-Err\n+SendError\n$-1\n$6\nbad "),
      0xff,
      0xfe,
      ...utf8("\n$-1\n"),
    ]);

    channel.events().onError((error) => errors.push(error));
    sockets.at(-1)!.receive(frame.buffer);

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ type: "SendError" });
    expect((errors[0] as Error).message.startsWith("bad ")).toBe(true);
    expect(channel.state).toBe("connected");
  });

  it("contains throwing listeners and honors mid-dispatch disposal", async () => {
    const { channel } = await establish();
    const errors: unknown[] = [];
    const order: string[] = [];
    channel.events().onError((error) => errors.push(error));
    let disposeSecond: () => void = () => undefined;
    channel.segment("chat").onMessage(() => {
      order.push("first");
      disposeSecond();
      throw new Error("listener-secret");
    });

    disposeSecond = channel
      .segment("chat")
      .onMessage(() => order.push("second"));
    channel.segment("chat").onMessage(() => order.push("third"));

    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "x"));

    expect(order).toEqual(["first", "third"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      message:
        "A listener callback threw; the channel caught the error and kept running.",
    });
    expect(channel.state).toBe("connected");
  });

  it("fans out nested arrays preserving arrival order", async () => {
    const { channel } = await establish();
    const delivered: string[] = [];
    channel
      .segment("chat")
      .onMessage((_payload, metadata) => delivered.push(metadata.messageId));

    const first = "@MSG\n$4\nuser\n$4\nchat\n$4\nal-1\n:1\n$1\na\n";
    const second = "@MSG\n$4\nuser\n$4\nchat\n$4\nal-2\n:2\n$1\nb\n";
    sockets.at(-1)!.receive(utf8(`*2\n${first}${second}`).buffer);

    expect(delivered).toEqual(["al-1", "al-2"]);
  });
});

describe("channel-wide delivery", () => {
  it("receives every segment's deliveries, with or without segment listeners", async () => {
    const { channel } = await establish();
    const seen: string[] = [];
    channel
      .events()
      .onMessage((payload, metadata) =>
        seen.push(`${metadata.segmentId}:${new TextDecoder().decode(payload)}`),
      );
    channel.segment("chat").onMessage(() => undefined);

    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "hi"));
    sockets.at(-1)!.receive(messageFrame("default", "id-2", "yo"));
    sockets.at(-1)!.receive(messageFrame("no-listener", "id-3", "ok"));

    expect(seen).toEqual(["chat:hi", "default:yo", "no-listener:ok"]);
  });

  it("runs after the segment's listeners in the same dispatch", async () => {
    const { channel } = await establish();
    const order: string[] = [];
    channel.events().onMessage(() => order.push("channel"));
    channel.segment("chat").onMessage(() => order.push("segment"));

    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "x"));

    expect(order).toEqual(["segment", "channel"]);
  });

  it("sees a duplicate once and never a delivery without an id", async () => {
    const { channel } = await establish();
    const delivered: string[] = [];
    channel
      .events()
      .onMessage((_payload, metadata) => delivered.push(metadata.messageId));

    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "x"));
    sockets.at(-1)!.receive(messageFrame("other", "id-1", "x"));
    sockets.at(-1)!.receive(messageFrame("chat", null, "x"));

    expect(delivered).toEqual(["id-1"]);
  });

  it("contains a throwing listener and stops after disposal", async () => {
    const { channel } = await establish();
    const errors: unknown[] = [];
    const delivered: string[] = [];
    channel.events().onError((error) => errors.push(error));
    const stopThrowing = channel.events().onMessage(() => {
      throw new Error("listener-secret");
    });
    const stopRecording = channel
      .events()
      .onMessage((_payload, metadata) => delivered.push(metadata.messageId));

    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "x"));
    stopThrowing();
    stopRecording();
    sockets.at(-1)!.receive(messageFrame("chat", "id-2", "x"));

    expect(delivered).toEqual(["id-1"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      message:
        "A listener callback threw; the channel caught the error and kept running.",
    });
    expect(channel.state).toBe("connected");
  });

  it("removes only its own channel listener", async () => {
    const { channel } = await establish();
    const delivered: string[] = [];
    const removeChannelListener = channel
      .events()
      .onMessage(() => delivered.push("removed"));
    channel.events().onMessage(() => delivered.push("channel"));
    channel.segment("chat").onMessage(() => delivered.push("segment"));
    channel.segment("chat").subscribe();

    removeChannelListener();
    removeChannelListener();
    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "x"));

    expect(delivered).toEqual(["segment", "channel"]);
    expect(sentFrames()).toEqual(["@SUB\n$4\nchat\n"]);
  });

  // The server decides what arrives; the SDK never gates on subscriptions.
  it("delivers whatever the subscription state", async () => {
    const { channel } = await establish();
    const delivered: string[] = [];
    channel
      .segment("chat")
      .onMessage((_payload, metadata) => delivered.push(metadata.messageId));
    channel.segment("chat").subscribe().cancel();

    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "x"));

    expect(delivered).toEqual(["id-1"]);
  });
});

describe("listener re-entry", () => {
  it("publishes from inside a message listener", async () => {
    const { channel } = await establish();
    const seen: string[] = [];
    let published: Promise<void> | undefined;
    channel.segment("chat").onMessage(() => {
      published = channel
        .segment("chat")
        .publish({ payload: utf8("reply"), messageId: "reply-1" });
    });

    channel.events().onMessage((_payload, metadata) => {
      seen.push(metadata.messageId);
    });

    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "hi"));
    await published;

    expect(seen).toEqual(["id-1"]);
    expect(sentFrames()).toEqual(["@PUB\n$4\nchat\n$7\nreply-1\n$5\nreply\n"]);
  });

  it("subscribes and cancels from inside a message listener", async () => {
    const { channel } = await establish();
    const held = channel.segment("old").subscribe();
    channel.events().onMessage(() => {
      held.cancel();
      channel.segment("new").subscribe();
    });

    sockets.at(-1)!.receive(messageFrame("chat", "id-1", "hi"));

    expect(sentFrames()).toEqual([
      "@SUB\n$3\nold\n",
      "@UNSUB\n$3\nold\n",
      "@SUB\n$3\nnew\n",
    ]);
  });

  it("closes from inside a message listener without throwing", async () => {
    const { channel } = await establish();
    const errors: unknown[] = [];
    const seen: string[] = [];
    let closing: Promise<void> | undefined;
    channel.events().onError((error) => errors.push(error));
    channel.segment("chat").onMessage(() => {
      closing = channel.close();
    });

    channel.events().onMessage((_payload, metadata) => {
      seen.push(metadata.messageId);
    });

    expect(() =>
      sockets.at(-1)!.receive(messageFrame("chat", "id-1", "hi")),
    ).not.toThrow();
    await closing;
    sockets.at(-1)!.receive(messageFrame("chat", "id-2", "hi"));

    expect(channel.state).toBe("closed");
    expect(seen).toEqual(["id-1"]);
    expect(errors).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
