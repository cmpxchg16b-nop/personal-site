# Collaboration

NestJS 12 collaboration control service and programmatic endpoint client. The long-lived protocol, identity, actor and lifecycle design is in [`docs/collaboration-control-system.md`](../../docs/collaboration-control-system.md).

## Requirements

- Node.js 24 (>= 20.11 supported by the package)
- Go toolchain for the real end-to-end test
- A running signalling endpoint for standalone operation

## Toolchain

```sh
npm ci
npm run dev          # Nest watch mode; requires COLLABORATION_* configuration
npm run check        # Prettier, ESLint, strict tsc, unit/integration tests, build
npm run test:e2e     # Build, then run real Go serve + supervised Node + headless UAs
npm run test:coverage
```

The production entry point is `dist/main.js`. It creates a Nest application context, not an HTTP listener. The controller registers in the collaboration identity channel, while `src/client/collaboration-client.ts` is the script/browser-UA-independent protocol reference used by the E2E.

Besides rooms, heartbeats and text chat, the client exposes `leaveRoom(roomId)` for response-less active-leave notifications and `listChatHistory(roomId,{cursor?,limit?})` for newest-first history pages. Every room has an independent store actor; messages contain `serialNo`, `createdAt`, `updatedAt`, `senderId`, `roomId`, and a `{mimeType,text}` content object. History is memory-only and is destroyed with its room.

## Standalone configuration

The parent Go process normally supplies all settings. For direct development, set:

```sh
export COLLABORATION_SS_URL=ws://127.0.0.1:8080/api/ss/ws
export COLLABORATION_JWT=<session-token-for-the-fixed-service-subject>
npm run build && npm start
```

Optional positive-integer millisecond settings:

- `COLLABORATION_HEARTBEAT_TIMEOUT_MS` (15000)
- `COLLABORATION_SWEEP_INTERVAL_MS` (1000)
- `COLLABORATION_PARTICIPANT_SYNC_INTERVAL_MS` (10000)
- `COLLABORATION_KEEP_ALIVE_INTERVAL_MS` (5000)
- `COLLABORATION_RECONNECT_INTERVAL_MS` (2000)
- `COLLABORATION_REGISTER_REPLY_TIMEOUT_MS` (5000)
- `COLLABORATION_MAX_ROOMS` (1024; positive integer)
- `COLLABORATION_MAX_CHAT_MESSAGES_PER_ROOM` (1000; positive integer)

Set `COLLABORATION_DEBUG=1` to emit structured signaling diagnostics (message types, addresses and errors only); it never logs the JWT or opaque payload and is disabled by default.

The fixed identities and the complete request/response/event shapes are defined in the design document; do not create another configuration source or service address.
