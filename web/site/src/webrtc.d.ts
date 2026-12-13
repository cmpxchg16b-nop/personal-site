// TypeScript's DOM declarations currently omit RTCIceServer.credentialType.
// The server configuration and browser runtime support password credentials;
// OAuth is intentionally not part of this configuration surface.
interface RTCIceServer {
  credentialType?: "password";
}
