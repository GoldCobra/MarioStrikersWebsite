// The visitor's sign-in state (/api/auth/me), asked once per page: the navigation's login button and the own row
// in the leaderboards and the players list share the answer.

import { toPositiveInt } from "@ms/shared/text";

export interface AuthUser {
  readonly id?: string;
  readonly username?: string;
  readonly global_name?: string;
  readonly avatar?: string;
}

export interface AuthStatus {
  readonly authenticated?: boolean;
  readonly user?: AuthUser;
  /** The member's own player, when they have a profile. */
  readonly player_id?: unknown;
  /** Further menu entries the account carries, e.g. a page only some members have. */
  readonly account_links?: unknown;
  readonly my_club?: unknown;
  /** The API serves sample data (local development). */
  readonly fixtures: boolean;
}

let status: Promise<AuthStatus> | null = null;

/** The sign-in state; rejects when the API cannot tell. */
export function authStatus(): Promise<AuthStatus> {
  status ??= fetch("/api/auth/me", { credentials: "same-origin", headers: { Accept: "application/json" } }).then(
    async (response) => {
      if (!response.ok) throw new Error("Auth status failed.");
      const body = (await response.json()) as Omit<AuthStatus, "fixtures"> | null;
      return { ...(body ?? {}), fixtures: response.headers.get("X-Data-Source") === "fixtures" };
    },
  );
  return status;
}

/** The signed-in visitor's player; null when nobody is signed in, the account has no profile or the API cannot tell. */
export async function ownPlayerId(): Promise<number | null> {
  try {
    const current = await authStatus();
    return current.authenticated === true ? toPositiveInt(current.player_id) : null;
  } catch {
    return null;
  }
}
