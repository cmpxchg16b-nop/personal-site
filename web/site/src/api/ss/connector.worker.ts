// Dedicated Worker entry point. No DOM, React, storage or business signalling
// implementation is imported here; only original JSON frames cross the network.
import { SSConnectorCore } from "./connector_core";
import {
  openSSWebSocket,
  openSSWebTransport,
} from "./connector_transport";

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage: (message: unknown) => void;
};

const connector = new SSConnectorCore(
  {
    postMessage: (message) => scope.postMessage(message),
  },
  {
    openWebSocket: openSSWebSocket,
    openWebTransport:
      typeof globalThis.WebTransport === "undefined"
        ? undefined
        : openSSWebTransport,
  },
);

scope.onmessage = (event) => connector.receive(event.data);
