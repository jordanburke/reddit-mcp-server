import { type Either, Left, Option, Right } from "functype"

/** A Claude Desktop `${user_config.<key>}` placeholder that Desktop left unfilled. */
const UNFILLED_PLACEHOLDER = /^\$\{user_config\.[^}]+\}$/

/**
 * Read an environment variable, treating an empty or whitespace-only value as unset.
 *
 * dotenv turns a `KEY=` line into an empty string, so a copied `.env.example` would
 * otherwise read as configured: `OAUTH_TOKEN=` locked out every HTTP client, and
 * `REDDIT_AUTH_MODE=authenticated` with blank credentials started keyless instead of failing.
 * The value is returned as written; it is not trimmed, so a password may contain spaces.
 *
 * An unfilled Claude Desktop placeholder such as `${user_config.reddit_safe_mode}` also counts as
 * unset. Desktop passes the placeholder through as text when a setting has no saved value and no
 * `default` in manifest.json. Read as a value, it made the server exit on an invalid Safe Mode, and
 * sent placeholder text to Reddit as credentials.
 */
export function readEnv(name: string, env: NodeJS.ProcessEnv = process.env): Option<string> {
  return Option(env[name]).filter((value) => value.trim() !== "" && !UNFILLED_PLACEHOLDER.test(value))
}

const ARCHIVE_DEFAULT_RETRIES = 1
// Each wait is up to 10s and get_post_comments makes two archive requests, so two retries can wait 40s,
// plus the time the requests take. The MCP TypeScript client's default request timeout is 60s.
const ARCHIVE_MAX_RETRIES = 2

/** Retries of a throttled archive query, from `REDDIT_ARCHIVE_MAX_RETRIES`: 0 to 2, default 1. */
export function readArchiveMaxRetries(env: NodeJS.ProcessEnv = process.env): number {
  const retries = Number(readEnv("REDDIT_ARCHIVE_MAX_RETRIES", env).getOrElse(() => String(ARCHIVE_DEFAULT_RETRIES)))
  return Number.isFinite(retries) && retries >= 0
    ? Math.min(Math.floor(retries), ARCHIVE_MAX_RETRIES)
    : ARCHIVE_DEFAULT_RETRIES
}

/** True when both `REDDIT_USERNAME` and `REDDIT_PASSWORD` are set to non-blank values. */
export function hasUserCredentials(env: NodeJS.ProcessEnv = process.env): boolean {
  return readEnv("REDDIT_USERNAME", env).isSome() && readEnv("REDDIT_PASSWORD", env).isSome()
}

const REDDIT_SESSION_COOKIE_PAIR = /(?:^|;\s*)reddit_session=/

/**
 * Validate a copied `Cookie` header for web session mode. Returns the normalized header, or an
 * error that never repeats the cookie. A line break or other control character makes fetch reject
 * the header, and the raw fetch error can echo the value, so a malformed cookie must be caught
 * before it is sent anywhere. `setting` is the variable the error names.
 */
export function parseSessionCookie(raw: string, setting = "REDDIT_SESSION_COOKIE"): Either<string, string> {
  const value = raw
    .trim()
    .replace(/^cookie:\s*/i, "")
    .trim()
  if (value === "") return Left(`${setting} is empty`)
  if ([...value].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) {
    return Left(`${setting} is malformed: it must be a single header line with no line breaks`)
  }
  if ([...value].some((ch) => ch.charCodeAt(0) > 255)) {
    return Left(`${setting} is malformed: it contains a character that a header can't carry, such as a curly quote`)
  }
  if (!REDDIT_SESSION_COOKIE_PAIR.test(value)) {
    return Left(`${setting} is malformed: it must contain a reddit_session cookie`)
  }
  return Right(value)
}
