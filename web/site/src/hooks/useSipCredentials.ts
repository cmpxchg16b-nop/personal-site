"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  SIP_UNAVAILABLE_MESSAGE,
  SipServiceUnavailableError,
  type SipCredential,
  type SipCredentialInput,
  type SipCredentialResponse,
  type SipTunnel,
} from "@/api/ss/siptunnel";
import { useSipServiceStatus, useSipTunnel } from "@/api/ss/siptunnelProvider";

export const SIP_CREDENTIALS_QUERY_KEY = ["sip", "credentials"] as const;

// The credential wire types live with the tunnel that carries them.
export type {
  SipRegistration,
  SipRegistrationState,
  SipTransport,
} from "@/api/ss/siptunnel";
export type Credential = SipCredential;
export type CredentialInput = SipCredentialInput;

export class SipCredentialsApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "SipCredentialsApiError";
  }
}

// requireTunnel turns a missing tunnel into the same failure the service
// itself reports while it is not registered.
function requireTunnel(tunnel: SipTunnel | null): SipTunnel {
  if (tunnel === null) {
    throw new SipCredentialsApiError(503, SIP_UNAVAILABLE_MESSAGE);
  }
  return tunnel;
}

function toApiError(err: unknown, what: string): SipCredentialsApiError {
  if (err instanceof SipCredentialsApiError) return err;
  if (err instanceof SipServiceUnavailableError) {
    return new SipCredentialsApiError(503, SIP_UNAVAILABLE_MESSAGE);
  }
  const message = err instanceof Error ? err.message : String(err);
  return new SipCredentialsApiError(504, `${what} failed: ${message}`);
}

async function respond(
  response: SipCredentialResponse,
  what: string,
): Promise<SipCredentialResponse> {
  if (response.status >= 400) {
    throw new SipCredentialsApiError(
      response.status,
      response.err !== undefined && response.err !== ""
        ? response.err
        : `${what} failed: ${response.status}`,
    );
  }
  return response;
}

/** The caller's credentials and their server-observed registration states. */
export async function fetchSipCredentials(
  tunnel: SipTunnel | null,
): Promise<Credential[]> {
  try {
    const response = await respond(
      await requireTunnel(tunnel).request({ op: "list" }),
      "Listing SIP credentials",
    );
    return response.credentials ?? [];
  } catch (err) {
    throw toApiError(err, "Listing SIP credentials");
  }
}

/** Saves a credential; a 201 means saved, not registered. */
export async function createSipCredential(
  tunnel: SipTunnel | null,
  input: CredentialInput,
): Promise<Credential> {
  try {
    const response = await respond(
      await requireTunnel(tunnel).request({ op: "create", input }),
      "Creating a SIP credential",
    );
    if (response.credential === undefined) {
      throw new SipCredentialsApiError(500, "The SIP service returned no credential");
    }
    return response.credential;
  } catch (err) {
    throw toApiError(err, "Creating a SIP credential");
  }
}

/** Replaces the desired configuration; a blank password keeps the stored one. */
export async function updateSipCredential(
  tunnel: SipTunnel | null,
  id: string,
  input: CredentialInput,
): Promise<Credential> {
  try {
    const response = await respond(
      await requireTunnel(tunnel).request({ op: "update", id, input }),
      "Updating a SIP credential",
    );
    if (response.credential === undefined) {
      throw new SipCredentialsApiError(500, "The SIP service returned no credential");
    }
    return response.credential;
  } catch (err) {
    throw toApiError(err, "Updating a SIP credential");
  }
}

/** Removes a credential and de-REGISTERs it. */
export async function deleteSipCredential(
  tunnel: SipTunnel | null,
  id: string,
): Promise<void> {
  try {
    await respond(
      await requireTunnel(tunnel).request({ op: "delete", id }),
      "Deleting a SIP credential",
    );
  } catch (err) {
    throw toApiError(err, "Deleting a SIP credential");
  }
}

export function useSipCredentials() {
  const tunnel = useSipTunnel();
  const status = useSipServiceStatus();
  return useQuery({
    queryKey: SIP_CREDENTIALS_QUERY_KEY,
    queryFn: () => fetchSipCredentials(tunnel),
    refetchInterval: 3000,
    refetchIntervalInBackground: false,
    // While the SIP capability is unavailable the list is left as it was:
    // the settings page shows the unavailability instead of a load error.
    enabled: tunnel !== null && status.state === "available",
  });
}

function useInvalidateSipCredentials() {
  const queryClient = useQueryClient();
  return () =>
    queryClient.invalidateQueries({ queryKey: SIP_CREDENTIALS_QUERY_KEY });
}

export function useCreateSipCredential() {
  const tunnel = useSipTunnel();
  const invalidate = useInvalidateSipCredentials();
  return useMutation({
    mutationFn: (input: CredentialInput) => createSipCredential(tunnel, input),
    onSuccess: invalidate,
  });
}

export function useUpdateSipCredential() {
  const tunnel = useSipTunnel();
  const invalidate = useInvalidateSipCredentials();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: CredentialInput }) =>
      updateSipCredential(tunnel, id, input),
    onSuccess: invalidate,
  });
}

export function useDeleteSipCredential() {
  const tunnel = useSipTunnel();
  const invalidate = useInvalidateSipCredentials();
  return useMutation({
    mutationFn: (id: string) => deleteSipCredential(tunnel, id),
    onSuccess: invalidate,
  });
}
