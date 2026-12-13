import { expect, vi } from "vitest";
import { utf8 } from "../fixtures/codec-vectors";
import { createTestChannel, flushMicrotasks } from "../helpers/channel";
import { sockets, type TestWebSocket } from "../helpers/websocket";

export async function establish(setup = createTestChannel()) {
  vi.useFakeTimers();
  const pending = setup.channel.connect();
  await flushMicrotasks();
  sockets.at(-1)!.open();
  await pending;

  return setup;
} // end function establish

// Laid out like the server's ErrorMessage.
export function errorFrame(
  type: string,
  message: string,
  subType: string | null = null,
  resource = "$-1\n",
): ArrayBufferLike {
  const subTypeField = subType === null ? "$-1\n" : `+${subType}\n`;

  return utf8(
    `-Err\n+${type}\n${subTypeField}$${utf8(message).length}\n${message}\n` +
      resource,
  ).buffer;
} // end function errorFrame

export function sentFrames(): string[] {
  return sockets
    .at(-1)!
    .send.mock.calls.map(([bytes]) =>
      new TextDecoder().decode(bytes as Uint8Array),
    );
} // end function sentFrames

// Runs the scheduled reconnect attempt: test retry delays are zero, which fake
// timers run one millisecond later.
export async function startReconnectAttempt(): Promise<TestWebSocket> {
  const socketCount = sockets.length;
  await vi.advanceTimersByTimeAsync(1);
  await flushMicrotasks();
  expect(sockets).toHaveLength(socketCount + 1);

  return sockets.at(-1)!;
} // end function startReconnectAttempt

export async function reconnect(): Promise<void> {
  (await startReconnectAttempt()).open();
  await flushMicrotasks();
} // end function reconnect

// Every send then fails with Backpressure, so publishes wait in the queue.
export function fillWriter(socket: TestWebSocket): void {
  socket.bufferedAmount = 2 * 1024 * 1024;
} // end function fillWriter

export function publishFrame(
  segmentId: string,
  messageId: string,
  body: string,
) {
  return `@PUB\n$${segmentId.length}\n${segmentId}\n$${messageId.length}\n${messageId}\n$${body.length}\n${body}\n`;
} // end function publishFrame

// Tracks whether a promise has settled without awaiting it.
export function track(promise: Promise<void>): { settled: boolean } {
  const state = { settled: false };
  promise.then(
    () => (state.settled = true),
    () => (state.settled = true),
  );

  return state;
} // end function track
