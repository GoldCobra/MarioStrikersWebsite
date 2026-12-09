// The admin page (docs/adr/0011): loads GET /api/admin/overview and shows it, then the club moderation (club
// management plan B2, admin-clubs.ts: GET /api/admin/clubs and its actions), the players (docs/adr/0017,
// admin-players.ts: GET /api/admin/players and the rename) and the XP card (docs/adr/0022, admin-xp.ts:
// GET /api/admin/xp, the switch, the testers, a player's XP). The page itself is only ever served to
// an admin, but the access can end while it is open (role removed, admin session over): the API then answers 404
// like for any unknown path, and the page offers a fresh login that returns here.

import { escapeHtml } from "@ms/shared/html";
import { loginPath } from "@ms/shared/site/navigation";
import { adminClubListHtml, adminClubsHtml, type AdminClubsResponse, type AdminClubsView } from "./admin-clubs.ts";
import { adminOverviewHtml, type AdminOverviewResponse } from "./admin-overview.ts";
import {
  adminPlayerListHtml,
  adminPlayersHtml,
  type AdminPlayerRow,
  type AdminPlayersResponse,
  type AdminPlayersView,
} from "./admin-players.ts";
import { adminXpHtml, adminXpPlayerHtml, type AdminXpPlayerResponse, type AdminXpResponse } from "./admin-xp.ts";

const OVERVIEW_URL = "/api/admin/overview";
const CLUBS_URL = "/api/admin/clubs";
const PLAYERS_URL = "/api/admin/players";
const XP_URL = "/api/admin/xp";

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function statePanel(title: string, message: string, action: string): string {
  return [
    '<section class="profile-state-panel">',
    `<h2 class="profile-state-title">${escapeHtml(title)}</h2>`,
    `<p class="profile-state-message">${escapeHtml(message)}</p>`,
    `<p class="profile-state-actions">${action}</p>`,
    "</section>",
  ].join("");
}

function accessEndedHtml(): string {
  const here = window.location.pathname;
  return statePanel(
    "Admin access ended",
    "Your admin access has ended: the admin role was removed or this login is too old for the admin page.",
    `<a class="profile-action-button" href="${escapeHtml(loginPath(here))}">Log in again</a>`,
  );
}

async function adminRequest(
  method: "GET" | "POST" | "DELETE",
  url: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const response = await fetch(url, {
    method,
    credentials: "same-origin",
    cache: "no-store",
    headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, unknown> | null };
}

/** The club moderation under the overview: the list, its search, one open form and the actions. */
function initClubs(root: HTMLElement, mount: HTMLElement): void {
  let response: AdminClubsResponse | null = null;
  let view: AdminClubsView = { query: "", form: null };
  let busy = false;

  const status = (text: string): void => {
    const line = mount.querySelector<HTMLElement>("[data-admin-club-status]");
    if (line) line.textContent = text;
  };
  const drawList = (): void => {
    const list = mount.querySelector<HTMLElement>("[data-admin-club-list]");
    if (list && response) list.innerHTML = adminClubListHtml(response, view);
  };

  async function load(): Promise<void> {
    const answer = await adminRequest("GET", CLUBS_URL).catch(() => null);
    if (answer?.status === 404) {
      root.querySelector<HTMLElement>("[data-admin-content]")?.replaceChildren();
      root.querySelector<HTMLElement>("[data-admin-content]")?.insertAdjacentHTML("beforeend", accessEndedHtml());
      return;
    }
    if (answer?.status !== 200 || !answer.body) {
      mount.innerHTML = "<h3>Clubs</h3><p>The clubs could not be loaded.</p>";
      return;
    }
    response = answer.body as unknown as AdminClubsResponse;
    mount.innerHTML = adminClubsHtml(response, view);
  }

  async function act(method: "POST" | "DELETE", clubId: number, path: string, body?: unknown): Promise<void> {
    if (busy) return;
    busy = true;
    status("Working…");
    try {
      const answer = await adminRequest(method, `${CLUBS_URL}/${String(clubId)}/${path}`, body);
      if (answer.status === 200 && answer.body) {
        response = answer.body as unknown as AdminClubsResponse;
        view = { ...view, form: null };
        drawList();
        status("Done. The action is in the admin log.");
        return;
      }
      if (answer.status === 404) {
        await load();
        return;
      }
      const fields = Array.isArray(answer.body?.fields) ? (answer.body.fields as { message?: unknown }[]) : [];
      const message = fields
        .map((field) => text(field.message))
        .filter(Boolean)
        .join(" ");
      status(message || text(answer.body?.error) || "This did not work. Please try again.");
    } catch {
      status("The website could not be reached. Please try again.");
    } finally {
      busy = false;
    }
  }

  mount.addEventListener("input", (event) => {
    const input = event.target instanceof HTMLInputElement ? event.target : null;
    if (input?.dataset.adminField === "search") {
      view = { ...view, query: input.value };
      drawList();
    } else if (input?.dataset.adminField === "confirm") {
      const row = input.closest<HTMLElement>("[data-club-row]");
      const club = response?.clubs.find((entry) => String(entry.club_id) === row?.dataset.clubRow);
      const button = row?.querySelector<HTMLButtonElement>('[data-admin-club="delete-confirm"]');
      if (button && club) button.disabled = input.value.trim() !== club.tag;
    }
  });
  mount.addEventListener("click", (event) => {
    const button =
      event.target instanceof Element ? event.target.closest<HTMLButtonElement>("[data-admin-club]") : null;
    if (!button || button.disabled) return;
    const clubId = Number(button.dataset.clubId);
    const row = button.closest<HTMLElement>("[data-club-row]");
    const field = (name: string): string =>
      row?.querySelector<HTMLInputElement>(`[data-admin-field="${name}"]`)?.value.trim() ?? "";
    switch (button.dataset.adminClub) {
      case "rename":
      case "delete":
        view = { ...view, form: { clubId, kind: button.dataset.adminClub } };
        status("");
        drawList();
        mount.querySelector<HTMLInputElement>("[data-club-row] input")?.focus();
        break;
      case "cancel":
        view = { ...view, form: null };
        drawList();
        break;
      case "rename-save":
        void act("POST", clubId, "rename", { name: field("name"), tag: field("tag") });
        break;
      case "logo":
        void act("DELETE", clubId, "logo");
        break;
      case "delete-confirm":
        void act("POST", clubId, "delete", { confirm_tag: field("confirm") });
        break;
    }
  });
  void load();
}

/** The players under the clubs: a search, the players found, one open rename and its refusal in place. */
function initPlayers(root: HTMLElement, mount: HTMLElement): void {
  let view: AdminPlayersView = { searched: false, players: [], form: null };
  let busy = false;

  const status = (message: string): void => {
    const line = mount.querySelector<HTMLElement>("[data-admin-player-status]");
    if (line) line.textContent = message;
  };
  const drawList = (): void => {
    const list = mount.querySelector<HTMLElement>("[data-admin-player-list]");
    if (list) list.innerHTML = adminPlayerListHtml(view);
  };
  const accessEnded = (): void => {
    const content = root.querySelector<HTMLElement>("[data-admin-content]");
    if (content) content.innerHTML = accessEndedHtml();
  };
  const focusName = (): void => {
    mount.querySelector<HTMLInputElement>("[data-admin-field='player-name']")?.focus();
  };

  async function search(query: string): Promise<void> {
    if (busy) return;
    busy = true;
    status("Searching…");
    try {
      const answer = await adminRequest("GET", `${PLAYERS_URL}?query=${encodeURIComponent(query)}`);
      if (answer.status === 404) {
        accessEnded();
        return;
      }
      if (answer.status !== 200 || !answer.body) {
        status(text(answer.body?.error) || "The players could not be loaded.");
        return;
      }
      view = { searched: true, players: (answer.body as unknown as AdminPlayersResponse).players, form: null };
      drawList();
      status("");
    } catch {
      status("The website could not be reached. Please try again.");
    } finally {
      busy = false;
    }
  }

  /** Sends the name as typed: the API trims it and refuses a name outside the rule, it never cuts one. */
  async function rename(playerId: number, name: string): Promise<void> {
    if (busy) return;
    busy = true;
    status("Working…");
    try {
      const answer = await adminRequest("POST", `${PLAYERS_URL}/${String(playerId)}/rename`, { name });
      const body = answer.body;
      if (answer.status === 200 && body) {
        const renamed = body.player as AdminPlayerRow;
        view = {
          ...view,
          players: view.players.map((player) => (player.player_id === renamed.player_id ? renamed : player)),
          form: null,
        };
        drawList();
        status(
          body.changed ? "Renamed. The rename is in the admin log." : "Nothing changed: the player has this name.",
        );
        return;
      }
      if (answer.status === 404 && body?.code !== "PLAYER_NOT_FOUND") {
        accessEnded();
        return;
      }
      const fields = Array.isArray(body?.fields) ? (body.fields as { message?: unknown }[]) : [];
      const refusal = fields
        .map((field) => text(field.message))
        .filter(Boolean)
        .join(" ");
      view = {
        ...view,
        form: { playerId, name, error: refusal || text(body?.error) || "This did not work. Please try again." },
      };
      drawList();
      status("");
      focusName();
    } catch {
      status("The website could not be reached. Please try again.");
    } finally {
      busy = false;
    }
  }

  mount.addEventListener("submit", (event) => {
    event.preventDefault();
    const query = mount.querySelector<HTMLInputElement>("[data-admin-field='player-search']")?.value.trim() ?? "";
    if (query) void search(query);
  });
  mount.addEventListener("click", (event) => {
    const button =
      event.target instanceof Element ? event.target.closest<HTMLButtonElement>("[data-admin-player]") : null;
    if (!button || button.disabled) return;
    const playerId = Number(button.dataset.playerId);
    switch (button.dataset.adminPlayer) {
      case "rename": {
        const player = view.players.find((entry) => entry.player_id === playerId);
        if (!player) return;
        view = { ...view, form: { playerId, name: player.name, error: "" } };
        status("");
        drawList();
        focusName();
        break;
      }
      case "cancel":
        view = { ...view, form: null };
        drawList();
        break;
      case "rename-save":
        void rename(playerId, mount.querySelector<HTMLInputElement>("[data-admin-field='player-name']")?.value ?? "");
        break;
    }
  });
  // Enter in the name field saves, like the profile's fields.
  mount.addEventListener("keydown", (event) => {
    const input = event.target instanceof HTMLInputElement ? event.target : null;
    if (event.key !== "Enter" || input?.dataset.adminField !== "player-name" || !view.form) return;
    event.preventDefault();
    void rename(view.form.playerId, input.value);
  });
  mount.innerHTML = adminPlayersHtml(view);
}

/** The XP card under the players: the switch, the go-live, the testers and one player's XP. */
function initXp(root: HTMLElement, mount: HTMLElement): void {
  let response: AdminXpResponse | null = null;
  let busy = false;

  const status = (message: string): void => {
    const line = mount.querySelector<HTMLElement>("[data-admin-xp-status]");
    if (line) line.textContent = message;
  };
  const accessEnded = (): void => {
    const content = root.querySelector<HTMLElement>("[data-admin-content]");
    if (content) content.innerHTML = accessEndedHtml();
  };
  const draw = (message = ""): void => {
    if (!response) return;
    const player = mount.querySelector<HTMLElement>("[data-admin-xp-player]")?.innerHTML ?? "";
    mount.innerHTML = adminXpHtml(response);
    const below = mount.querySelector<HTMLElement>("[data-admin-xp-player]");
    if (below) below.innerHTML = player;
    status(message);
  };

  async function load(): Promise<void> {
    const answer = await adminRequest("GET", XP_URL).catch(() => null);
    if (answer?.status === 404) {
      accessEnded();
      return;
    }
    if (answer?.status !== 200 || !answer.body) {
      mount.innerHTML = "<h3>XP</h3><p>The XP card could not be loaded.</p>";
      return;
    }
    response = answer.body as unknown as AdminXpResponse;
    draw();
  }

  /** A change: its answer is the card as it is now; a refusal stays in the status line. */
  async function change(method: "POST" | "DELETE", path: string, body: unknown, done: string): Promise<void> {
    if (busy) return;
    busy = true;
    status("Working…");
    try {
      const answer = await adminRequest(method, `${XP_URL}/${path}`, body);
      if (answer.status === 200 && answer.body) {
        response = answer.body as unknown as AdminXpResponse;
        draw(done);
        return;
      }
      if (answer.status === 404 && answer.body?.code !== "PLAYER_NOT_FOUND") {
        accessEnded();
        return;
      }
      status(text(answer.body?.error) || "This did not work. Please try again.");
    } catch {
      status("The website could not be reached. Please try again.");
    } finally {
      busy = false;
    }
  }

  async function lookup(playerId: string): Promise<void> {
    const below = mount.querySelector<HTMLElement>("[data-admin-xp-player]");
    if (!below || busy) return;
    busy = true;
    below.innerHTML = "<p>Loading…</p>";
    try {
      const answer = await adminRequest("GET", `${XP_URL}/players/${encodeURIComponent(playerId)}`);
      if (answer.status === 404 && answer.body?.code !== "PLAYER_NOT_FOUND") {
        accessEnded();
        return;
      }
      below.innerHTML =
        answer.status === 200 && answer.body
          ? adminXpPlayerHtml(answer.body as unknown as AdminXpPlayerResponse)
          : `<p>${escapeHtml(text(answer.body?.error) || "This player could not be loaded.")}</p>`;
    } catch {
      below.innerHTML = "<p>The website could not be reached. Please try again.</p>";
    } finally {
      busy = false;
    }
  }

  mount.addEventListener("input", (event) => {
    const input = event.target instanceof HTMLInputElement ? event.target : null;
    if (input?.dataset.adminField !== "xp-confirm" || !response) return;
    const go = mount.querySelector<HTMLButtonElement>('[data-admin-xp="go-live"]');
    if (go) go.disabled = input.value.trim() !== response.go_live_confirmation;
  });
  mount.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.target instanceof HTMLFormElement ? event.target : null;
    const value = (name: string): string =>
      form?.querySelector<HTMLInputElement>(`[data-admin-field="${name}"]`)?.value.trim() ?? "";
    if (form?.hasAttribute("data-admin-xp-tester") && value("xp-tester")) {
      void change(
        "POST",
        "testers",
        { player_id: Number(value("xp-tester")) },
        "Tester added. It is in the admin log.",
      );
    } else if (form?.hasAttribute("data-admin-xp-lookup") && value("xp-player")) {
      void lookup(value("xp-player"));
    }
  });
  mount.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("[data-admin-xp]") : null;
    if (!button || button.disabled) return;
    const action = button.dataset.adminXp ?? "";
    if (action.startsWith("mode-")) {
      void change("POST", "mode", { mode: action.slice(5) }, "Switched. It is in the admin log.");
    } else if (action === "go-live") {
      const confirm = mount.querySelector<HTMLInputElement>('[data-admin-field="xp-confirm"]')?.value.trim() ?? "";
      void change("POST", "go-live", { confirm }, "XP is live for everyone. It is in the admin log.");
    } else if (action === "tester-remove") {
      void change(
        "DELETE",
        `testers/${button.dataset.playerId ?? ""}`,
        undefined,
        "Tester removed. It is in the admin log.",
      );
    }
  });
  void load();
}

async function load(root: HTMLElement, content: HTMLElement): Promise<void> {
  root.setAttribute("aria-busy", "true");
  content.innerHTML = '<p class="profile-loading">Loading the admin overview...</p>';
  try {
    const response = await fetch(OVERVIEW_URL, {
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (response.status === 404) {
      content.innerHTML = accessEndedHtml();
      return;
    }
    if (!response.ok) throw new Error(`Admin overview failed with HTTP ${String(response.status)}.`);
    content.innerHTML = `${adminOverviewHtml((await response.json()) as AdminOverviewResponse)}<div data-admin-clubs></div><div data-admin-players></div><div data-admin-xp></div>`;
    const clubs = content.querySelector<HTMLElement>("[data-admin-clubs]");
    if (clubs) initClubs(root, clubs);
    const players = content.querySelector<HTMLElement>("[data-admin-players]");
    if (players) initPlayers(root, players);
    const xp = content.querySelector<HTMLElement>("[data-admin-xp]");
    if (xp) initXp(root, xp);
  } catch {
    content.innerHTML = statePanel(
      "Admin overview unavailable",
      "The admin overview could not be loaded.",
      '<button class="profile-action-button" type="button" data-admin-action="retry">Try again</button>',
    );
  } finally {
    root.setAttribute("aria-busy", "false");
  }
}

export function initAdminPage(root: HTMLElement): void {
  const content = root.querySelector<HTMLElement>("[data-admin-content]") ?? root;
  root.addEventListener("click", (event) => {
    const retry = event.target instanceof Element ? event.target.closest("[data-admin-action='retry']") : null;
    if (retry) void load(root, content);
  });
  void load(root, content);
}
