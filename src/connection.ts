import {
  getSafeParsedConnectionConfiguration,
  getSafeParsedCredentials,
  type ConnectionConfiguration,
} from "./credentials";

import type { CredentialProvider } from "./credential-types";
import { createCredentialUrl, validateBaseUrl } from "./connection-url";
import { MessageDecoder } from "./decode";
import { ConfigurationError, ConnectionError, ProtocolError } from "./errors";
import type { ServerMessage } from "./messages";
import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  MAXIMUM_BUFFERED_BYTES,
  MAXIMUM_COMMAND_BYTES,
} from "./constants";

export type ConnectionOptions = {
  readonly credentialProvider: CredentialProvider;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly onMessage: (message: ServerMessage) => void;
  readonly onClose?: () => void;
  readonly onError?: (error: ConnectionError | ProtocolError) => void;
};

export class ConnectionHandle {
  private closed = false;

  constructor(
    private readonly socket: WebSocket,
    private readonly removeDataListeners: () => void,
  ) {}

  send(bytes: Uint8Array): void {
    if (this.closed || this.socket.readyState !== this.socket.OPEN) {
      throw new ConnectionError(
        "NotConnected",
        "Connection is not open; the WebSocket is closing or closed.",
      );
    }

    if (
      !(bytes instanceof Uint8Array) ||
      bytes.byteLength > MAXIMUM_COMMAND_BYTES
    ) {
      throw new ConfigurationError(
        "Invalid outgoing command. It must be a Uint8Array of at most 2 MiB.",
      );
    }

    if (
      !Number.isFinite(this.socket.bufferedAmount) ||
      this.socket.bufferedAmount < 0
    ) {
      throw new ConnectionError(
        "Transport",
        "Invalid WebSocket buffering state: bufferedAmount is not a finite, non-negative number.",
      );
    }

    if (
      this.socket.bufferedAmount + bytes.byteLength >
      MAXIMUM_BUFFERED_BYTES
    ) {
      throw new ConnectionError(
        "Backpressure",
        "WebSocket buffer is full: this command would take unsent data past 2 MiB. Retry once the buffer drains.",
      );
    }

    try {
      this.socket.send(new Uint8Array(bytes));
    } catch {
      // The native send threw after hand-off; acceptance is uncertain.
      throw new ConnectionError(
        "DeliveryUnknown",
        "WebSocket send threw after the command was handed over, so it may or may not have been sent.",
      );
    }
  } // end method send

  get bufferedAmount(): number {
    return this.socket.bufferedAmount;
  } // end getter bufferedAmount

  close(): void {
    if (this.closed) return;
    this.closed = true;
    // The close listener stays attached (once-only) so the native close
    // event remains observable through onClose; only data listeners detach.
    this.removeDataListeners();

    if (
      this.socket.readyState !== this.socket.CLOSING &&
      this.socket.readyState !== this.socket.CLOSED
    ) {
      try {
        this.socket.close();
      } catch {
        // Handle remains closed when native close fails.
      }
    }
  } // end method close
} // end class ConnectionHandle

export async function openConnection(
  configuration: ConnectionConfiguration,
  options: ConnectionOptions,
): Promise<ConnectionHandle> {
  const parsedConfiguration =
    getSafeParsedConnectionConfiguration(configuration);

  if (
    typeof options?.credentialProvider !== "function" ||
    typeof options.onMessage !== "function"
  ) {
    throw new ConfigurationError(
      "Invalid connection options. credentialProvider and onMessage must be functions.",
    );
  }

  if (typeof globalThis.AbortController !== "function") {
    throw new ConfigurationError(
      "AbortController is unavailable in this runtime; the client needs it to cancel connection attempts.",
    );
  }

  if (typeof globalThis.WebSocket !== "function") {
    throw new ConfigurationError(
      "WebSocket is unavailable in this runtime; provide a global WebSocket implementation.",
    );
  }

  const baseUrl = validateBaseUrl(
    parsedConfiguration.baseUrl,
    parsedConfiguration.allowInsecureLoopback,
  );
  const controller = new AbortController();

  return new Promise<ConnectionHandle>((resolve, reject) => {
    let socket: WebSocket | undefined;
    let settled = false;

    const timeoutMs = options.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const timeout = setTimeout(
      () =>
        fail(
          new ConnectionError(
            "Timeout",
            `Connection attempt timed out after ${timeoutMs} ms.`,
          ),
        ),
      timeoutMs,
    );

    const removeAttemptListeners = (): void => {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", cancel);
      socket?.removeEventListener("open", opened);
      socket?.removeEventListener("error", handshakeFailed);
      socket?.removeEventListener("close", handshakeFailed);
    };

    const fail = (error: ConfigurationError | ConnectionError): void => {
      if (settled) return;
      settled = true;
      removeAttemptListeners();
      controller.abort();

      try {
        socket?.close();
      } catch {
        // Preserve selected safe error.
      }

      reject(error);
    };

    const cancel = (): void =>
      fail(
        new ConnectionError(
          "Cancelled",
          "Connection attempt cancelled by its abort signal.",
        ),
      );
    const handshakeFailed = (): void =>
      fail(
        new ConnectionError(
          "Transport",
          "WebSocket handshake failed: the server refused the connection or could not be reached. Check the base URL, the app id, the credentials and the channel reference.",
        ),
      );

    const opened = (): void => {
      if (settled || !socket) return;
      settled = true;
      removeAttemptListeners();
      resolve(createHandle(socket, options));
    };

    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) {
      cancel();
      return;
    }

    void requestCredentialsAndOpenSocket(
      parsedConfiguration,
      baseUrl,
      options.credentialProvider,
      controller.signal,
      {
        isSettled: () => settled,
        onSocket: (createdSocket) => {
          socket = createdSocket;
          socket.addEventListener("open", opened);
          socket.addEventListener("error", handshakeFailed);
          socket.addEventListener("close", handshakeFailed);
        },
        onFailure: fail,
      },
    );
  });
} // end function openConnection

async function requestCredentialsAndOpenSocket(
  parsedConfiguration: ReturnType<typeof getSafeParsedConnectionConfiguration>,
  baseUrl: URL,
  credentialProvider: CredentialProvider,
  signal: AbortSignal,
  attempt: {
    isSettled(): boolean;
    onSocket(socket: WebSocket): void;
    onFailure(error: ConfigurationError | ConnectionError): void;
  },
): Promise<void> {
  let providedCredentials: unknown;

  try {
    providedCredentials = await credentialProvider({
      channelReference: parsedConfiguration.channelReference,
      ...parsedConfiguration.recovery,
      signal,
    });
  } catch {
    if (attempt.isSettled()) return;
    attempt.onFailure(
      new ConnectionError(
        "Transport",
        "Credential acquisition failed: the credential provider threw or rejected.",
      ),
    );
    return;
  }

  if (attempt.isSettled()) return;

  let credentials: ReturnType<typeof getSafeParsedCredentials>;

  try {
    credentials = getSafeParsedCredentials(providedCredentials);
  } catch (error) {
    // Names which credential field failed, never its value.
    attempt.onFailure(error as ConfigurationError);
    return;
  }

  try {
    const socket = new WebSocket(
      createCredentialUrl(
        baseUrl,
        parsedConfiguration.appId,
        parsedConfiguration.channelReference,
        credentials,
      ),
    );
    attempt.onSocket(socket);
    socket.binaryType = "arraybuffer";
  } catch {
    if (attempt.isSettled()) return;
    attempt.onFailure(
      new ConnectionError("Transport", "WebSocket creation failed."),
    );
  }
} // end function requestCredentialsAndOpenSocket

function createHandle(
  socket: WebSocket,
  options: ConnectionOptions,
): ConnectionHandle {
  let handle: ConnectionHandle;

  const removeDataListeners = (): void => {
    socket.removeEventListener("message", receiveMessage);
    socket.removeEventListener("error", receiveError);
  };

  const report = (error: ConnectionError | ProtocolError): void => {
    try {
      options.onError?.(error);
    } catch {
      // User callbacks cannot escape native event dispatch.
    }
  };

  const reportError = (error: ConnectionError | ProtocolError): void => {
    report(error);
    handle.close();
  };

  // A decoder is built per transport message over that message's own bytes,
  // so nothing spans frames and a bad frame cannot desynchronize the next
  // one. Dropping it costs exactly that frame, which is why these report
  // without closing the socket (DECODE-01).
  const reportFrameError = (error: ProtocolError): void => report(error);

  const receiveMessage = (event: MessageEvent): void => {
    if (!(event.data instanceof ArrayBuffer)) {
      reportFrameError(
        new ProtocolError("Expected a binary WebSocket message.", "message", 0),
      );
      return;
    }

    let message: ServerMessage;

    try {
      message = new MessageDecoder(new Uint8Array(event.data)).decode();
    } catch (error) {
      reportFrameError(
        error instanceof ProtocolError
          ? error
          : new ProtocolError("Message decoding failed.", "message", 0),
      );
      return;
    }

    try {
      options.onMessage(message);
    } catch {
      reportError(new ConnectionError("Transport", "Message callback failed."));
    }
  };

  const receiveError = (): void =>
    reportError(new ConnectionError("Transport", "WebSocket failed."));

  const receiveClose = (): void => {
    // The once-only close listener has already detached itself; closing the
    // handle detaches the data listeners and marks it closed.
    handle.close();
    try {
      options.onClose?.();
    } catch {
      // User callbacks cannot escape native event dispatch.
    }
  };

  handle = new ConnectionHandle(socket, removeDataListeners);
  socket.addEventListener("message", receiveMessage);
  socket.addEventListener("error", receiveError);
  socket.addEventListener("close", receiveClose, { once: true });
  return handle;
} // end function createHandle
