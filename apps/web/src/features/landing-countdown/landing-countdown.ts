// The home page countdowns: the local season (computed in the browser) and the competitive season
// (from /api/competitive-season/current, on the server's clock). Both tick every second; the competitive
// season is reloaded every minute and shortly after its countdown runs out, and a new season loads its image.

import { competitiveSeasonArtworkLabel, competitiveSeasonLabel } from "@ms/shared/competitive-seasons";
import {
  competitiveSeasonPhase,
  countdownSegmentsHtml,
  localSeasonPhase,
  seasonImageMayBeBehind,
  timeMs,
  type CompetitiveSeason,
  type CountdownPhase,
} from "./season-clock.ts";

interface SeasonStatus {
  readonly season?: CompetitiveSeason | null;
  readonly server_now_utc?: unknown;
}

const SEASON_API_URL = "/api/competitive-season/current";
const SEASON_IMAGE_URL = "/api/competitive-season/current/image";

function renderCountdown(node: HTMLElement, phase: CountdownPhase, segmentsHtml: string): void {
  const headline = node.closest(".landing-club")?.querySelector(".landing-club-headline");
  if (headline) headline.textContent = phase.headline;
  node.innerHTML =
    `<span class="landing-countdown-prefix">${phase.prefix}</span>` +
    `<span class="landing-countdown-group">${segmentsHtml}</span>`;
}

export function initLandingCountdown(): void {
  const localNodes = Array.from(document.querySelectorAll<HTMLElement>("[data-local-season-countdown]"));
  const competitiveNodes = Array.from(document.querySelectorAll<HTMLElement>("[data-competitive-season-countdown]"));
  if (!localNodes.length && !competitiveNodes.length) return;
  const seasonImage = document.querySelector<HTMLImageElement>(".landing-club--competitive-season .landing-club-image");
  // The bare panel the image falls back to while the API cannot be reached (lib/image-fallbacks.ts uses it once).
  const imageFallback = seasonImage?.getAttribute("data-fallback-src") ?? null;
  let imageSeasonId: string | null = null;

  let status: SeasonStatus | null = null;
  let statusGeneratedAtMs = 0;
  let serverOffsetMs = 0;
  let requestInFlight = false;
  let refreshAfterTarget = false;

  /** The image comes from the API, which redirects to the artwork of the season it serves, so the first answer
   * normally only names the season the image already shows: setting it again would repaint it and delay the
   * largest contentful paint. It loads the season's image again (under its own URL, so the browser does not reuse
   * the image it has) for a new season while the page stays open, for an image that fell back to the bare panel,
   * and when the first answer's cached data may be newer than the image's (a cache refresh between the two). */
  const applySeasonImage = (season: CompetitiveSeason): void => {
    if (!seasonImage) return;
    const seasonId = typeof season.id === "number" || typeof season.id === "string" ? String(season.id) : "";
    if (seasonId === imageSeasonId) return;
    const fellBack = imageFallback !== null && !seasonImage.hasAttribute("data-fallback-src");
    const pageStartMs = Date.now() - performance.now() - serverOffsetMs;
    const behind = imageSeasonId === null && seasonImageMayBeBehind(statusGeneratedAtMs, pageStartMs);
    const reload = imageSeasonId !== null || fellBack || behind;
    imageSeasonId = seasonId;
    const label = competitiveSeasonLabel(season.display_name);
    const shown = label ? competitiveSeasonArtworkLabel(label) : "";
    seasonImage.setAttribute(
      "alt",
      `Competitive Season${shown ? ` ${shown.charAt(0).toUpperCase()}${shown.slice(1)}` : ""}`,
    );
    if (!reload) return;
    if (imageFallback !== null) seasonImage.setAttribute("data-fallback-src", imageFallback);
    seasonImage.setAttribute("src", `${SEASON_IMAGE_URL}?season=${encodeURIComponent(seasonId)}`);
  };

  const renderCompetitive = (nowMs: number): void => {
    const season = status?.season;
    if (!competitiveNodes.length || !season) return;
    applySeasonImage(season);
    const phase = competitiveSeasonPhase(season, nowMs);
    const segments = countdownSegmentsHtml(phase.remainingMs);
    for (const node of competitiveNodes) renderCountdown(node, phase, segments);
    if (phase.targetMs && phase.remainingMs <= 0 && !refreshAfterTarget) {
      refreshAfterTarget = true;
      window.setTimeout(() => void loadSeason(), 5000);
    }
  };

  const renderAll = (): void => {
    const nowMs = Date.now() - serverOffsetMs;
    if (localNodes.length) {
      const phase = localSeasonPhase(nowMs);
      const segments = countdownSegmentsHtml(phase.remainingMs);
      for (const node of localNodes) renderCountdown(node, phase, segments);
    }
    renderCompetitive(nowMs);
  };

  const loadSeason = async (): Promise<void> => {
    if (!competitiveNodes.length || requestInFlight) return;
    requestInFlight = true;
    try {
      const response = await fetch(SEASON_API_URL, { headers: { Accept: "application/json" }, cache: "no-store" });
      if (!response.ok) throw new Error(`Competitive season API failed with ${response.status}`);
      const payload = (await response.json()) as SeasonStatus | null;
      const serverNowMs = timeMs(payload?.server_now_utc);
      status = payload;
      statusGeneratedAtMs = timeMs(response.headers.get("X-Data-Generated-At"));
      serverOffsetMs = serverNowMs ? Date.now() - serverNowMs : 0;
      refreshAfterTarget = false;
      renderAll();
    } catch (error) {
      console.warn("[landing-countdown] Competitive season status failed:", error);
    } finally {
      requestInFlight = false;
    }
  };

  renderAll();
  void loadSeason();
  window.setInterval(renderAll, 1000);
  window.setInterval(() => void loadSeason(), 60_000);
}
