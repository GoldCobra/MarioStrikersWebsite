// Typed configuration, read once at startup. Every variable is listed in .env.example; a test keeps
// the two in sync. Production fails fast when the database settings are missing or the session secret
// is too short.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

export interface MssqlConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly poolMin: number;
  readonly poolMax: number;
  readonly poolIdleTimeoutMs: number;
  readonly connectionTimeoutMs: number;
  readonly requestTimeoutMs: number;
  /** The SQL Server container presents its own self-signed certificate. */
  readonly trustServerCertificate: boolean;
  readonly tlsMinVersion: "TLSv1" | "TLSv1.1" | "TLSv1.2" | "TLSv1.3";
}

export interface DiscordConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly guildId: string;
  readonly apiBase: string;
  readonly botToken: string;
  readonly eventsCategoryId: string;
  readonly eventsRefreshIntervalMs: number;
  readonly memberFetchTimeoutMs: number;
}

export interface SessionConfig {
  readonly secret: string;
  readonly cookieName: string;
  readonly cookieSecure: boolean;
  readonly ttlMs: number;
  readonly authStateTtlMs: number;
}

/** The hidden admin page (modules/admin/). Off unless switched on and complete; see adminConfigProblems. */
export interface AdminConfig {
  readonly enabled: boolean;
  /** Roles on the Discord server (DISCORD_GUILD_ID) that make a member an admin, by id. */
  readonly roleIds: readonly string[];
  /** The page's secret path segment: /_/<token>/. */
  readonly pathToken: string;
  /** How long a member's roles are trusted before Discord is asked again. */
  readonly roleCacheTtlMs: number;
}

/** Club management (docs/adr/0012). */
export interface ClubConfig {
  /** The shared secret of the bot's internal route for its invitation buttons; "" switches the route off. */
  readonly internalSecret: string;
  /** Time between two runs of the club lifecycle job; 0 switches it off. */
  readonly lifecycleIntervalMs: number;
}

/** The competitive rating engine (docs/adr/0020). */
export interface CompetitiveConfig {
  /** The shared secret of the internal routes futbot calls (/internal/competitive/…); "" switches them off. */
  readonly internalSecret: string;
  /**
   * COMPETITIVE_JOBS: the engine's background jobs this API runs (seasons, mirror, whr; docs/adr/0020; xp, the XP
   * catch-up, docs/adr/0022). Empty runs none, as in local development; production runs all four.
   */
  readonly jobs: readonly string[];
}

/** The Recharged API (docs/adr/0016). */
export interface RechargedConfig {
  /** RECHARGED_API_KEYS: "live:<sha256 hex>" entries (two while a key is replaced); none keeps the API off. */
  readonly apiKeys: readonly string[];
  /**
   * RECHARGED_DISCORD_CLIENT_IDS: the client ids of Recharged's Discord applications, whose players' access tokens the
   * Recharged login accepts; none keeps the login route off (docs/adr/0017).
   */
  readonly discordClientIds: readonly string[];
}

export type LogLevel = "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";

export interface Config {
  readonly production: boolean;
  /** Production logs requests (info); development and tests only warnings. */
  readonly logLevel: LogLevel;
  readonly port: number;
  readonly host: string;
  /** Reverse proxies in front of the API (production: Caddy and nginx). */
  readonly trustProxyHops: number;
  readonly corsOrigin: string;
  readonly rateLimitEnabled: boolean;
  readonly flareSolverrUrl: string;
  readonly leaderboardDefaultLimit: number;
  readonly leaderboardMaxLimit: number;
  readonly publicDataCache: {
    readonly ttlMs: number;
    readonly refreshIntervalMs: number;
    readonly parallelism: number;
  };
  readonly clubLogos: {
    readonly cachePath: string;
    readonly maxBytes: number;
    readonly fetchTimeoutMs: number;
    readonly failureRetryMs: number;
  };
  /** Time between two runs of the player title sync; 0 switches it off. */
  readonly titleSyncIntervalMs: number;
  readonly clubs: ClubConfig;
  readonly competitive: CompetitiveConfig;
  readonly recharged: RechargedConfig;
  readonly discord: DiscordConfig;
  readonly session: SessionConfig;
  readonly admin: AdminConfig;
  readonly mssql: MssqlConfig;
}

type Env = Readonly<Record<string, string | undefined>>;

function readString(env: Env, name: string, fallback = ""): string {
  return env[name] || fallback;
}

function readInt(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readBool(env: Env, name: string, fallback: boolean): boolean {
  const raw = (env[name] ?? "").trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return fallback;
}

/** Comma-separated values without blanks. */
function readList(env: Env, name: string): string[] {
  return readString(env, name)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

const LOG_LEVELS: readonly LogLevel[] = ["fatal", "error", "warn", "info", "debug", "trace", "silent"];
const MIN_SESSION_SECRET_LENGTH = 32;
const DISCORD_SNOWFLAKE = /^\d{17,20}$/;
// At least 128 random bits in base64url (22 characters).
const ADMIN_PATH_TOKEN = /^[A-Za-z0-9_-]{22,128}$/;
const ADMIN_ROLE_CACHE_TTL_MS = { min: 1000, max: 5 * 60 * 1000 };

function readLogLevel(env: Env, fallback: LogLevel): LogLevel {
  const value = readString(env, "LOG_LEVEL", fallback);
  const level = LOG_LEVELS.find((candidate) => candidate === value);
  if (!level) throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")}, not ${value}.`);
  return level;
}

function readTlsVersion(env: Env): MssqlConfig["tlsMinVersion"] {
  const value = readString(env, "MSSQL_TLS_MIN_VERSION", "TLSv1.2");
  if (value === "TLSv1" || value === "TLSv1.1" || value === "TLSv1.2" || value === "TLSv1.3") return value;
  throw new Error(`MSSQL_TLS_MIN_VERSION must be TLSv1, TLSv1.1, TLSv1.2 or TLSv1.3, not ${value}.`);
}

export interface LoadConfigOptions {
  readonly cwd?: string;
}

export function loadConfig(env: Env, options: LoadConfigOptions = {}): Config {
  const cwd = options.cwd ?? process.cwd();
  const production = env.NODE_ENV === "production";
  const config: Config = {
    production,
    logLevel: readLogLevel(env, production ? "info" : "warn"),
    port: readInt(env, "PORT", 8787),
    host: readString(env, "HOST", "0.0.0.0"),
    trustProxyHops: readInt(env, "TRUST_PROXY_HOPS", 0),
    corsOrigin: readString(env, "CORS_ORIGIN", "*"),
    rateLimitEnabled: readBool(env, "RATE_LIMIT_ENABLED", production),
    flareSolverrUrl: readString(env, "FLARESOLVERR_URL", "http://localhost:8191"),
    leaderboardDefaultLimit: readInt(env, "LEADERBOARD_DEFAULT_LIMIT", 100),
    leaderboardMaxLimit: readInt(env, "LEADERBOARD_MAX_LIMIT", 500),
    publicDataCache: {
      ttlMs: readInt(env, "PUBLIC_DATA_CACHE_TTL_MS", 60_000),
      refreshIntervalMs: readInt(env, "PUBLIC_DATA_CACHE_REFRESH_INTERVAL_MS", 60_000),
      parallelism: readInt(env, "PUBLIC_DATA_CACHE_PARALLELISM", 2),
    },
    clubLogos: {
      cachePath: readString(env, "CLUB_LOGO_CACHE_PATH", resolve(cwd, ".cache/club-logos")),
      maxBytes: readInt(env, "CLUB_LOGO_MAX_BYTES", 5 * 1024 * 1024),
      fetchTimeoutMs: readInt(env, "CLUB_LOGO_FETCH_TIMEOUT_MS", 15_000),
      failureRetryMs: readInt(env, "CLUB_LOGO_FAILURE_RETRY_MS", 6 * 60 * 60 * 1000),
    },
    titleSyncIntervalMs: readInt(env, "TITLE_SYNC_INTERVAL_MS", 24 * 60 * 60 * 1000),
    clubs: {
      internalSecret: readString(env, "CLUB_INTERNAL_SECRET"),
      lifecycleIntervalMs: readInt(env, "CLUB_LIFECYCLE_INTERVAL_MS", 5 * 60 * 1000),
    },
    competitive: {
      internalSecret: readString(env, "COMPETITIVE_INTERNAL_SECRET"),
      jobs: readList(env, "COMPETITIVE_JOBS"),
    },
    recharged: {
      apiKeys: readList(env, "RECHARGED_API_KEYS"),
      discordClientIds: readList(env, "RECHARGED_DISCORD_CLIENT_IDS"),
    },
    discord: {
      clientId: readString(env, "DISCORD_CLIENT_ID"),
      clientSecret: readString(env, "DISCORD_CLIENT_SECRET"),
      redirectUri: readString(env, "DISCORD_REDIRECT_URI"),
      guildId: readString(env, "DISCORD_GUILD_ID"),
      apiBase: readString(env, "DISCORD_API_BASE", "https://discord.com/api/v10"),
      botToken: readString(env, "DISCORD_BOT_TOKEN") || readString(env, "BOT_TOKEN"),
      eventsCategoryId: readString(env, "DISCORD_EVENTS_CATEGORY_ID"),
      eventsRefreshIntervalMs: readInt(env, "DISCORD_EVENTS_REFRESH_INTERVAL_MS", 60 * 60 * 1000),
      memberFetchTimeoutMs: readInt(env, "DISCORD_MEMBER_FETCH_TIMEOUT_MS", 5000),
    },
    session: {
      secret: readString(env, "SESSION_SECRET"),
      cookieName: readString(env, "SESSION_COOKIE_NAME", "msc_session"),
      cookieSecure: readBool(env, "SESSION_COOKIE_SECURE", production),
      ttlMs: readInt(env, "SESSION_TTL_MS", 7 * 24 * 60 * 60 * 1000),
      authStateTtlMs: readInt(env, "AUTH_STATE_TTL_MS", 10 * 60 * 1000),
    },
    admin: {
      enabled: readBool(env, "ADMIN_ENABLED", false),
      roleIds: readList(env, "ADMIN_ROLE_IDS"),
      pathToken: readString(env, "ADMIN_PATH_TOKEN"),
      roleCacheTtlMs: Math.min(
        Math.max(readInt(env, "ADMIN_ROLE_CACHE_TTL_MS", 60_000), ADMIN_ROLE_CACHE_TTL_MS.min),
        ADMIN_ROLE_CACHE_TTL_MS.max,
      ),
    },
    mssql: {
      host: readString(env, "MSSQL_HOST"),
      port: readInt(env, "MSSQL_PORT", 1433),
      database: readString(env, "MSSQL_DATABASE"),
      user: readString(env, "MSSQL_USER"),
      password: readString(env, "MSSQL_PASSWORD"),
      poolMin: readInt(env, "MSSQL_POOL_MIN", 1),
      poolMax: readInt(env, "MSSQL_POOL_MAX", 10),
      poolIdleTimeoutMs: readInt(env, "MSSQL_POOL_IDLE_TIMEOUT_MS", 300_000),
      connectionTimeoutMs: readInt(env, "MSSQL_CONNECTION_TIMEOUT_MS", 5_000),
      requestTimeoutMs: readInt(env, "MSSQL_REQUEST_TIMEOUT_MS", 15_000),
      trustServerCertificate: readBool(env, "MSSQL_TRUST_SERVER_CERTIFICATE", true),
      tlsMinVersion: readTlsVersion(env),
    },
  };
  if (production) {
    assertMssqlConfigured(config.mssql);
    const secretLength = config.session.secret.length;
    if (secretLength > 0 && secretLength < MIN_SESSION_SECRET_LENGTH) {
      throw new Error(`SESSION_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters.`);
    }
    const clubSecretLength = config.clubs.internalSecret.length;
    if (clubSecretLength > 0 && clubSecretLength < MIN_SESSION_SECRET_LENGTH) {
      throw new Error(`CLUB_INTERNAL_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters.`);
    }
    const competitiveSecretLength = config.competitive.internalSecret.length;
    if (competitiveSecretLength > 0 && competitiveSecretLength < MIN_SESSION_SECRET_LENGTH) {
      throw new Error(`COMPETITIVE_INTERNAL_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters.`);
    }
  }
  return config;
}

export function missingMssqlSettings(mssql: MssqlConfig): string[] {
  const missing: string[] = [];
  if (!mssql.host) missing.push("MSSQL_HOST");
  if (!mssql.database) missing.push("MSSQL_DATABASE");
  if (!mssql.user) missing.push("MSSQL_USER");
  if (!mssql.password) missing.push("MSSQL_PASSWORD");
  return missing;
}

export function assertMssqlConfigured(mssql: MssqlConfig): void {
  const missing = missingMssqlSettings(mssql);
  if (missing.length) throw new Error(`Missing MSSQL config: ${missing.join(", ")}`);
}

/** Discord login needs the OAuth application and a session secret; without them it is switched off. */
export function isDiscordLoginConfigured(config: Config): boolean {
  const { discord, session } = config;
  return Boolean(discord.clientId && discord.clientSecret && discord.redirectUri && discord.guildId && session.secret);
}

/**
 * What keeps a switched-on admin page off: the settings at fault, by variable name (never a value). The page
 * needs the login (sessions), the bot token (live role checks), at least one role id and a long random path.
 */
export function adminConfigProblems(config: Config): string[] {
  const { admin, discord } = config;
  const problems: string[] = [];
  if (!isDiscordLoginConfigured(config)) problems.push("Discord login (DISCORD_* and SESSION_SECRET)");
  if (!discord.botToken) problems.push("DISCORD_BOT_TOKEN");
  if (!admin.roleIds.length || !admin.roleIds.every((id) => DISCORD_SNOWFLAKE.test(id))) {
    problems.push("ADMIN_ROLE_IDS");
  }
  if (!ADMIN_PATH_TOKEN.test(admin.pathToken)) problems.push("ADMIN_PATH_TOKEN");
  return problems;
}

/** The admin page is on only when switched on and completely configured; anything else keeps it off. */
export function isAdminConfigured(config: Config): boolean {
  return config.admin.enabled && adminConfigProblems(config).length === 0;
}

/** Adds variables from a .env file without overriding the real environment. */
export function loadEnvFile(path: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!existsSync(path)) return;
  for (const [key, value] of Object.entries(parseEnv(readFileSync(path, "utf8")))) {
    env[key] ??= value;
  }
}
