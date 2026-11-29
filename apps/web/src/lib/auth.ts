// The visitor's sign-in state (/api/auth/me), asked once per page: the navigation's login button and the
// leaderboards' own row share the answer.

export interface AuthUser {
  readonly id?: string;
  readonly username?: string;
  readonly global_name?: string;
  readonly avatar?: string;
}

export interface AuthStatus {
  readonly authenticated?: boolean;
  readonly user?: AuthUser;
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
