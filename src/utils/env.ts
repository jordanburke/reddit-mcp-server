import { Option } from "functype"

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

/** True when both `REDDIT_USERNAME` and `REDDIT_PASSWORD` are set to non-blank values. */
export function hasUserCredentials(env: NodeJS.ProcessEnv = process.env): boolean {
  return readEnv("REDDIT_USERNAME", env).isSome() && readEnv("REDDIT_PASSWORD", env).isSome()
}
