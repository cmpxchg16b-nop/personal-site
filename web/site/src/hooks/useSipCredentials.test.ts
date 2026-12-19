import { describe, expect, it, vi } from "vitest";

// The hook's tunnel imports use the "@/" alias, which the test runner does
// not resolve; the real tunnel module is loaded through a relative path and
// the React provider is stubbed (this suite exercises the request mapping).
vi.mock("@/api/ss/siptunnel", async () => import("../api/ss/siptunnel"));
vi.mock("@/api/ss/siptunnelProvider", () => ({
  useSipTunnel: () => null,
  useSipServiceStatus: () => ({ state: "connecting" }),
}));

import {
  SIP_UNAVAILABLE_MESSAGE,
  SipServiceUnavailableError,
  type SipCredentialResponse,
  type SipTunnel,
} from "../api/ss/siptunnel";
import {
  createSipCredential,
  deleteSipCredential,
  fetchSipCredentials,
  SipCredentialsApiError,
  updateSipCredential,
  type Credential,
  type CredentialInput,
} from "./useSipCredentials";

const credential: Credential = {
  id: "credential-1",
  sip_uri: "sip:alice@example.com",
  server: "example.com",
  username: "alice",
  transport: "tls",
  enabled: true,
  registration: { state: "registered", attempts: 1 },
};

const input: CredentialInput = {
  server: "example.com",
  username: "alice",
  password: "secret",
  transport: "tls",
  enabled: true,
};

// tunnelReturning answers each request with the next queued response.
function tunnelReturning(
  ...responses: SipCredentialResponse[]
): { tunnel: SipTunnel; request: ReturnType<typeof vi.fn> } {
  const queue = [...responses];
  const request = vi.fn(
    async (): Promise<SipCredentialResponse> => {
      const response = queue.shift();
      if (response === undefined) throw new Error("no queued response");
      return response;
    },
  );
  return { tunnel: { request } as unknown as SipTunnel, request };
}

function tunnelRejecting(err: Error): SipTunnel {
  return {
    request: vi.fn(async () => {
      throw err;
    }),
  } as unknown as SipTunnel;
}

describe("SIP credentials over the tunnel", () => {
  it("lists the caller's credentials without exposing a password field", async () => {
    const { tunnel, request } = tunnelReturning({
      requestId: "r1",
      status: 200,
      credentials: [credential],
    });

    await expect(fetchSipCredentials(tunnel)).resolves.toEqual([credential]);
    expect(request).toHaveBeenCalledWith({ op: "list" });
    expect(credential).not.toHaveProperty("password");
  });

  it("creates and updates with the exact credential input, including an empty update password", async () => {
    const { tunnel, request } = tunnelReturning(
      { requestId: "r1", status: 201, credential },
      { requestId: "r2", status: 200, credential },
    );

    await expect(createSipCredential(tunnel, input)).resolves.toEqual(
      credential,
    );
    const updateInput = { ...input, password: "" };
    await expect(
      updateSipCredential(tunnel, "account/primary", updateInput),
    ).resolves.toEqual(credential);

    expect(request).toHaveBeenNthCalledWith(1, { op: "create", input });
    expect(request).toHaveBeenNthCalledWith(2, {
      op: "update",
      id: "account/primary",
      input: updateInput,
    });
  });

  it("deletes by credential id and accepts a 204 response", async () => {
    const { tunnel, request } = tunnelReturning({
      requestId: "r1",
      status: 204,
    });

    await expect(
      deleteSipCredential(tunnel, "account/primary"),
    ).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledWith({
      op: "delete",
      id: "account/primary",
    });
  });

  it("surfaces the service's err field and status", async () => {
    const { tunnel } = tunnelReturning({
      requestId: "r1",
      status: 409,
      err: "already exists",
    });

    const request = createSipCredential(tunnel, input);
    await expect(request).rejects.toBeInstanceOf(SipCredentialsApiError);
    await expect(request).rejects.toMatchObject({
      status: 409,
      message: "already exists",
    });
  });

  it("falls back to the operation and status when the service sends no err", async () => {
    const { tunnel } = tunnelReturning({ requestId: "r1", status: 503 });

    await expect(fetchSipCredentials(tunnel)).rejects.toMatchObject({
      status: 503,
      message: "Listing SIP credentials failed: 503",
    });
  });

  it("reports the SIP capability unavailable without a tunnel or while it is unregistered", async () => {
    await expect(fetchSipCredentials(null)).rejects.toMatchObject({
      status: 503,
      message: SIP_UNAVAILABLE_MESSAGE,
    });

    const tunnel = tunnelRejecting(new SipServiceUnavailableError());
    await expect(createSipCredential(tunnel, input)).rejects.toMatchObject({
      status: 503,
      message: SIP_UNAVAILABLE_MESSAGE,
    });
    await expect(deleteSipCredential(tunnel, "credential-1")).rejects.toMatchObject(
      { status: 503, message: SIP_UNAVAILABLE_MESSAGE },
    );
  });

  it("maps a transport failure to a gateway timeout", async () => {
    const tunnel = tunnelRejecting(new Error("The SIP service did not answer in time"));

    await expect(fetchSipCredentials(tunnel)).rejects.toMatchObject({
      status: 504,
      message:
        "Listing SIP credentials failed: The SIP service did not answer in time",
    });
  });

  it("rejects a success that carries no credential", async () => {
    const { tunnel } = tunnelReturning({ requestId: "r1", status: 201 });

    await expect(createSipCredential(tunnel, input)).rejects.toMatchObject({
      status: 500,
      message: "The SIP service returned no credential",
    });
  });
});
