import {
  createClient,
  Client,
  type Channel,
  type ChannelError,
  type MessageMetadata,
  type PresenceEvent,
  type Segment,
  type ServerNotice,
} from "../../../src/index";
import { signCredentials, type SigningPayload } from "./credentials";

function requireEnvironment(name: string): string {
  const value = process.env[name];

  if (!value) {
    throw new Error(
      `${name} is not set. Copy the four CELERIS_* values into a local ` +
        `.env (gitignored): CELERIS_WS_URL, CELERIS_APP_ID, ` +
        `CELERIS_CLIENT_ID and CELERIS_SIGNING_SECRET. Any stack works — change the URL and ` +
        `credentials to point elsewhere.`,
    );
  }

  return value;
} // end function requireEnvironment

export const websocketUrl = () => requireEnvironment("CELERIS_WS_URL");

export const appId = () => requireEnvironment("CELERIS_APP_ID");

export const clientId = () => requireEnvironment("CELERIS_CLIENT_ID");

export const signingSecret = () => requireEnvironment("CELERIS_SIGNING_SECRET");

// Optional: a gateway that routes to a different server node, used for the
// second connection of the cross-node tests. Without it, those tests skip,
// because two connections through one gateway can share a node.
export const hasPeerWebsocketUrl = () =>
  Boolean(process.env.CELERIS_WS_URL_PEER);

export const peerWebsocketUrl = () => requireEnvironment("CELERIS_WS_URL_PEER");

// The SDK gives every publish its own id, which the server delivers as is
// (RESEND-01): msg__js_v<version>__, then 16 random bytes as hex.
export const GENERATED_MESSAGE_ID =
  /^msg__js_v[0-9]+\.[0-9]+\.[0-9]+[A-Za-z0-9._]*__[0-9a-f]{32}$/;

let channelCounter = 0;

export function uniqueChannelReference(label: string): string {
  channelCounter += 1;

  return `jsqual-${label}-${Date.now()}-${channelCounter}`;
} // end function uniqueChannelReference

export function qualificationClient(
  payload: SigningPayload = {},
  baseUrl = websocketUrl(),
): Client {
  return createClient({
    baseUrl,
    appId: appId(),
    allowInsecureLoopback: true,
    credentialProvider: async () =>
      signCredentials(clientId(), signingSecret(), payload),
  });
} // end function qualificationClient

export function waitFor<T>(
  register: (deliver: (value: T) => void) => () => void,
  predicate: (value: T) => boolean,
  timeoutMs = 15_000,
  description = "expected event",
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      dispose();
      reject(new Error(`Timed out waiting for ${description}.`));
    }, timeoutMs);
    const dispose = register((value) => {
      if (!predicate(value)) return;
      clearTimeout(timer);
      dispose();
      resolve(value);
    });
  });
} // end function waitFor

// The listener yields (payload, metadata); tests read one object.
export type DeliveredMessage = MessageMetadata & {
  readonly payload: Uint8Array;
};

export function nextMessage(
  segment: Segment,
  predicate: (message: DeliveredMessage) => boolean,
  description = "a message delivery",
  timeoutMs = 15_000,
): Promise<DeliveredMessage> {
  return waitFor<DeliveredMessage>(
    (deliver) =>
      segment.onMessage((payload, metadata) =>
        deliver({ payload, ...metadata }),
      ),
    predicate,
    timeoutMs,
    description,
  );
} // end function nextMessage

export function nextNotice(
  channel: Channel,
  predicate: (notice: ServerNotice) => boolean,
  description = "a server notice",
  timeoutMs = 15_000,
): Promise<ServerNotice> {
  return waitFor<ServerNotice>(
    (deliver) => channel.events().onNotice(deliver),
    predicate,
    timeoutMs,
    description,
  );
} // end function nextNotice

export function nextPresence(
  segment: Segment,
  predicate: (event: PresenceEvent) => boolean,
  description = "a presence notification",
  timeoutMs = 15_000,
): Promise<PresenceEvent> {
  return waitFor<PresenceEvent>(
    (deliver) => segment.onPresence(deliver),
    predicate,
    timeoutMs,
    description,
  );
} // end function nextPresence

export function nextError(
  channel: Channel,
  predicate: (error: ChannelError) => boolean,
  description = "a channel error",
  timeoutMs = 15_000,
): Promise<ChannelError> {
  return waitFor<ChannelError>(
    (deliver) => channel.events().onError(deliver),
    predicate,
    timeoutMs,
    description,
  );
} // end function nextError

export async function connectedChannel(
  reference: string,
  payload: SigningPayload = {},
  baseUrl?: string,
): Promise<Channel> {
  const channel = qualificationClient(payload, baseUrl).channel(reference);
  await channel.connect();

  return channel;
} // end function connectedChannel
