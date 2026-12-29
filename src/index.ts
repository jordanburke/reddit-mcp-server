import { readFileSync } from "node:fs"

import dotenv from "dotenv"
import { Option, Try } from "functype"
import { type ContentResult, createHttpAccess, createServer } from "somamcp/node"
import { z } from "zod"

import { getRedditClient, initializeRedditClient, SESSION_READ_ONLY } from "./client/reddit-client"
import type {
  BotDisclosureConfig,
  CacheConfig,
  FormattedPostInfo,
  Page,
  RedditAuthMode,
  RedditPost,
  RedditSafeMode,
  RetryConfig,
  SafeModeConfig,
  UserContent,
} from "./types"
import { hasUserCredentials, parseSessionCookie, readArchiveMaxRetries, readEnv } from "./utils/env"
import {
  formatCommentInfo,
  formatPostInfo,
  formatSubredditInfo,
  formatTimestamp,
  formatUserInfo,
  truncateText,
} from "./utils/formatters"

// Load environment variables
dotenv.config({ quiet: true })

// Version injected at build time by tsdown
declare const __VERSION__: string
const VERSION = (typeof __VERSION__ !== "undefined" ? __VERSION__ : "0.0.0-dev") as `${number}.${number}.${number}`

// Web-session requests identify as a normal browser; Reddit serves its block page to bare "Mozilla/5.0"
// and to non-browser agents on cookie routes.
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6 Safari/605.1.15"

// Printed at every session-mode start, before the first request to Reddit.
const SESSION_RISK_WARNING = `[Warning] USE AT YOUR OWN RISK: Reddit may suspend or permanently ban your account for using session mode.
[Warning] It signs in with your browser cookie and presents itself to Reddit as Reddit's own website. It is not an approved API app.
[Warning] You alone are responsible for what happens to your account.`

// Read the session cookie from REDDIT_SESSION_COOKIE or the file named by REDDIT_SESSION_COOKIE_FILE.
// A copied "Cookie: name=value; ..." header is accepted; parseSessionCookie strips the prefix.
function readSessionCookie(): Option<string> {
  const inline = readEnv("REDDIT_SESSION_COOKIE")
  if (inline.isSome()) return inline
  const file = readEnv("REDDIT_SESSION_COOKIE_FILE").orUndefined()
  if (file === undefined) return Option.none()
  const content = Try(() => readFileSync(file, "utf8")).fold(
    (error) => {
      // Never print the path or the message, which repeats it: someone may have pasted the cookie there.
      const code = "code" in error ? String(error.code) : "unknown error"
      console.error(
        `[Error] Could not read the file named by REDDIT_SESSION_COOKIE_FILE (${code}). Set it to a file path`,
      )
      return process.exit(1)
    },
    (value) => value,
  )
  return content.trim() === "" ? Option.none() : Option(content)
}

// User-Agent validation and building
function validateUserAgent(userAgent: string, username?: string): void {
  const recommendedPattern = /^[\w-]+:[\w-]+:[\d.]+ \(by \/u\/\w+\)$/
  if (!recommendedPattern.test(userAgent)) {
    console.error("[Warning] User-Agent does not follow Reddit's recommended format")
    console.error("[Warning] Recommended: 'platform:app_id:version (by /u/username)'")
    console.error("[Warning] Non-standard User-Agents may increase ban risk")
    if (username !== undefined) {
      console.error(`[Warning] Consider using: 'typescript:reddit-mcp-server:${VERSION} (by /u/${username})'`)
    }
  }
}

function buildUserAgent(customAgent?: string, username?: string, sessionMode: boolean = false): string {
  if (customAgent !== undefined) {
    validateUserAgent(customAgent, username)
    return customAgent
  }

  if (sessionMode) {
    return BROWSER_USER_AGENT
  }

  if (username !== undefined) {
    const autoAgent = `typescript:reddit-mcp-server:${VERSION} (by /u/${username})`
    console.error(`[Setup] Auto-generated User-Agent: ${autoAgent}`)
    return autoAgent
  }

  const fallbackAgent = `typescript:reddit-mcp-server:${VERSION} (by /u/anonymous)`
  console.error(
    "[Setup] No REDDIT_USERNAME set — using anonymous User-Agent. Set REDDIT_USERNAME for a personalized agent.",
  )
  return fallbackAgent
}

// Safe mode configuration
function buildSafeModeConfig(safeMode: RedditSafeMode): SafeModeConfig {
  switch (safeMode) {
    case "off":
      return {
        enabled: false,
        mode: "off",
        writeDelayMs: 0,
        duplicateCheck: false,
        maxRecentHashes: 10,
      }
    case "standard":
      return {
        enabled: true,
        mode: "standard",
        writeDelayMs: 2000,
        duplicateCheck: true,
        maxRecentHashes: 10,
      }
    case "strict":
      return {
        enabled: true,
        mode: "strict",
        writeDelayMs: 5000,
        duplicateCheck: true,
        maxRecentHashes: 20,
      }
  }
}

// A tool failure the model can read as plain text. somamcp passes a returned ContentResult through
// unchanged; a thrown error would come back as an auto-classified JSON report instead.
function toolError(text: string): ContentResult {
  return { content: [{ text, type: "text" }], isError: true }
}

function unwrapClient() {
  return getRedditClient().orThrow(new Error("Reddit client not initialized"))
}

const ARCHIVE_DISCLAIMER =
  "\n\n> **Archive mode** — from the Arctic Shift archive, a free third-party copy of Reddit, not Reddit's API. Scores and comment counts lag and are often 0 or 1 on recent posts, and recent comments may be missing. Set REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET for live data."

// Footer naming where a page of results came from, plus any caveat the client attached.
function sourceDisclaimer(page: Page<unknown>): string {
  const notice = Option(page.notice).fold(
    () => "",
    (text) => `\n\n> **Note** — ${text}`,
  )
  return page.source === "arctic" ? `${notice}${ARCHIVE_DISCLAIMER}` : notice
}

type WriteClient = { readonly isSession: boolean; readonly sessionWrites: boolean }

// Write tools need an account: username/password credentials, or a web session with writes turned on.
// Session mode ignores username/password, so they never turn its writes on.
function hasWriteAccess(client: WriteClient): boolean {
  return client.isSession ? client.sessionWrites : hasUserCredentials()
}

function writeAccessError(client: WriteClient): string {
  return client.isSession
    ? SESSION_READ_ONLY
    : "User authentication required. Set REDDIT_USERNAME and REDDIT_PASSWORD, or use a web session (REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE and REDDIT_SESSION_WRITES=on)."
}

// Footer for single-item tools, which carry no page source: keyless reads come from the archive.
function archiveDisclaimer(client: { readonly keyless: boolean }): string {
  return client.keyless ? ARCHIVE_DISCLAIMER : ""
}

// Score and comment lines for a listed post. Archive stats lag, so archive pages omit them.
function postStatsLines(score: number, upvoteRatio: number, comments: number, source?: string): readonly string[] {
  return source === "arctic"
    ? []
    : [
        `- Score: ${score.toLocaleString()} (${(upvoteRatio * 100).toFixed(1)}% upvoted)`,
        `- Comments: ${comments.toLocaleString()}`,
      ]
}

function formatPostSummary(post: FormattedPostInfo, index: number, source?: string): string {
  return [
    `### ${index + 1}. ${post.title}`,
    `- Author: u/${post.author}`,
    ...postStatsLines(post.stats.score, post.stats.upvoteRatio, post.stats.comments, source),
    `- Posted: ${post.metadata.posted}`,
    `- Link: ${post.links.shortLink}`,
  ].join("\n")
}

// The archive lists newest-first whatever sort was asked for, so its heading must not claim a ranking.
function listingHeading(page: Page<unknown>, location: string, ranked: string): string {
  return page.source === "arctic" ? `# Newest posts from ${location}` : `# ${ranked}`
}

const SEARCH_ABOUT_MAX_LENGTH = 200

// One search hit. Subreddit (type=sr) and user (type=user) hits ride in the RedditPost shape with
// the subscriber or karma count in the title, so they skip the post-only fields.
function formatSearchResult(post: RedditPost, index: number, type: string, source?: string): string {
  const flags: ReadonlyArray<string> = [
    ...(post.over18 ? ["**NSFW**"] : []),
    ...(post.spoiler === true ? ["**Spoiler**"] : []),
  ]
  const heading = `### ${index + 1}. ${[post.title, ...flags].join(" ")}`
  const created = formatTimestamp(post.createdUtc)
  const link = `- Link: https://reddit.com${post.permalink}`

  if (type === "sr") {
    // Descriptions can hold line breaks and markdown rules; flatten them so they stay one list item.
    const about = truncateText((post.selftext ?? "").replace(/\s+/g, " ").trim(), SEARCH_ABOUT_MAX_LENGTH)
    return [heading, ...(about !== "" ? [`- About: ${about}`] : []), `- Created: ${created}`, link].join("\n")
  }
  if (type === "user") {
    return [heading, `- Account created: ${created}`, link].join("\n")
  }
  return [
    heading,
    `- Subreddit: r/${post.subreddit}`,
    `- Author: u/${post.author}`,
    ...postStatsLines(post.score, post.upvoteRatio, post.numComments, source),
    `- Posted: ${created}`,
    link,
  ].join("\n")
}

// Footer appended to paginated listings when more results are available.
function nextPageHint(after?: string): string {
  return Option(after).fold(
    () => "",
    (cursor) => `\n\n---\nMore results available — call again with after="${cursor}" for the next page.`,
  )
}

// Render a mixed posts+comments listing (saved / overview).
function formatUserContent(heading: string, content: UserContent): string {
  const postsSection =
    content.posts.length === 0
      ? ""
      : `## Posts (${content.posts.length})\n${content.posts
          .map(
            (post, index) =>
              `${index + 1}. ${post.title} — r/${post.subreddit}, score ${post.score.toLocaleString()} — https://reddit.com${post.permalink}`,
          )
          .join("\n")}\n\n`

  const commentsSection =
    content.comments.length === 0
      ? ""
      : `## Comments (${content.comments.length})\n${content.comments
          .map((comment, index) => {
            const formatted = formatCommentInfo(comment, 200)
            return `${index + 1}. in r/${comment.subreddit}: ${formatted.content} — ${formatted.link}`
          })
          .join("\n")}\n\n`

  const empty = content.posts.length === 0 && content.comments.length === 0 ? "No items found.\n\n" : ""

  return `# ${heading}\n\n${postsSection}${commentsSection}${empty}`.trimEnd() + nextPageHint(content.after)
}

// Initialize Reddit client
async function setupRedditClient() {
  // readEnv treats a blank value as unset, so a copied .env.example's `KEY=` lines mean "not configured".
  const clientId = readEnv("REDDIT_CLIENT_ID").orUndefined()
  const clientSecret = readEnv("REDDIT_CLIENT_SECRET").orUndefined()
  const customUserAgent = readEnv("REDDIT_USER_AGENT").orUndefined()
  const username = readEnv("REDDIT_USERNAME").orUndefined()
  const password = readEnv("REDDIT_PASSWORD").orUndefined()
  const authMode = readEnv("REDDIT_AUTH_MODE").getOrElse(() => "auto") as RedditAuthMode
  const safeMode = readEnv("REDDIT_SAFE_MODE").getOrElse(() => "standard") as RedditSafeMode

  // These errors never repeat the value: someone may have pasted a cookie or a password there.
  // Validate auth mode
  if (!["auto", "authenticated", "anonymous", "session"].includes(authMode)) {
    console.error("[Error] Invalid REDDIT_AUTH_MODE")
    console.error("[Error] Valid options are: auto, authenticated, anonymous, session")
    process.exit(1)
  }

  // Validate safe mode
  if (!["off", "standard", "strict"].includes(safeMode)) {
    console.error("[Error] Invalid REDDIT_SAFE_MODE")
    console.error("[Error] Valid options are: off, standard, strict")
    process.exit(1)
  }

  const sessionWrites = readEnv("REDDIT_SESSION_WRITES").getOrElse(() => "off")
  if (authMode === "session" && !["on", "off"].includes(sessionWrites)) {
    console.error("[Error] Invalid REDDIT_SESSION_WRITES")
    console.error("[Error] Valid options are: on, off")
    process.exit(1)
  }

  // In authenticated mode, require credentials
  if (authMode === "authenticated" && (clientId === undefined || clientSecret === undefined)) {
    console.error("[Error] Authenticated mode requires REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET")
    process.exit(1)
  }

  // For auto/anonymous, credentials are optional
  const hasCredentials = Boolean(clientId && clientSecret)
  // Strict opt-in: the cookie is used only when session mode is requested explicitly.
  const usesSession = authMode === "session"
  if (!usesSession && (readEnv("REDDIT_SESSION_COOKIE").isSome() || readEnv("REDDIT_SESSION_COOKIE_FILE").isSome())) {
    console.error("[Setup] The session cookie is ignored unless REDDIT_AUTH_MODE=session")
  }
  // Validate the cookie at startup; the error names the problem and never repeats the value.
  const sessionCookie = usesSession
    ? readSessionCookie().fold(
        () => {
          console.error("[Error] Session mode requires REDDIT_SESSION_COOKIE or REDDIT_SESSION_COOKIE_FILE")
          return process.exit(1)
        },
        (raw) =>
          parseSessionCookie(
            raw,
            readEnv("REDDIT_SESSION_COOKIE").fold(
              () => "The file named by REDDIT_SESSION_COOKIE_FILE",
              () => "REDDIT_SESSION_COOKIE",
            ),
          ).fold(
            (error) => {
              console.error(`[Error] ${error}`)
              return process.exit(1)
            },
            (value) => value,
          ),
      )
    : undefined

  // Build user-agent (auto-format with username if available)
  const userAgent = buildUserAgent(customUserAgent, username, usesSession)

  // Build safe mode config
  const safeModeConfig = buildSafeModeConfig(safeMode)

  // Build bot disclosure config
  const botDisclosureMode = readEnv("REDDIT_BOT_DISCLOSURE").getOrElse(() => "off")
  const defaultFooter =
    "\n\n---\n^(🤖 I am a bot | Built with) [^reddit-mcp-server](https://github.com/jordanburke/reddit-mcp-server)"
  const botDisclosureConfig: BotDisclosureConfig = {
    enabled: botDisclosureMode === "auto",
    footer: botDisclosureMode === "auto" ? readEnv("REDDIT_BOT_FOOTER").getOrElse(() => defaultFooter) : "",
  }

  // Build cache config (enabled by default to ease Reddit rate limits; opt out with REDDIT_CACHE=off)
  const cacheEnabled = readEnv("REDDIT_CACHE").getOrElse(() => "on") !== "off"
  const cacheMaxMb = Number(readEnv("REDDIT_CACHE_MAX_MB").getOrElse(() => "50"))
  const cacheConfig: CacheConfig = {
    enabled: cacheEnabled,
    maxBytes: (Number.isFinite(cacheMaxMb) && cacheMaxMb > 0 ? cacheMaxMb : 50) * 1024 * 1024,
  }

  // Retry on HTTP 429 with Retry-After backoff (opt out with REDDIT_MAX_RETRIES=0)
  const maxRetriesRaw = Number(readEnv("REDDIT_MAX_RETRIES").getOrElse(() => "3"))
  const retryConfig: RetryConfig = {
    maxRetries: Number.isFinite(maxRetriesRaw) && maxRetriesRaw >= 0 ? Math.floor(maxRetriesRaw) : 3,
    baseDelayMs: 1000,
    maxDelayMs: 60_000,
  }

  const client = initializeRedditClient({
    clientId: clientId ?? "",
    clientSecret: clientSecret ?? "",
    userAgent,
    username,
    password,
    authMode,
    sessionCookie,
    sessionWrites: sessionWrites === "on",
    safeMode: safeModeConfig,
    botDisclosure: botDisclosureConfig,
    cache: cacheConfig,
    retry: retryConfig,
    archiveMaxRetries: readArchiveMaxRetries(),
  })

  console.error("[Setup] Reddit client initialized")
  console.error(`[Setup] Authentication mode: ${authMode}`)

  if (authMode === "anonymous") {
    console.error(
      "[Warning] REDDIT_AUTH_MODE=anonymous is deprecated; it is now an alias for auto without credentials.",
    )
  }

  if (usesSession) {
    console.error("[Setup] Web session mode — using a signed-in browser session cookie (no API app required).")
    console.error(SESSION_RISK_WARNING)
    console.error("[Setup] Testing the session with Reddit...")
    const isConnected = await client.checkAuthentication()

    if (isConnected) {
      console.error("[Setup] ✓ Web session connection successful")
      console.error("[Setup] Using the Reddit API with a session bearer (about 100 requests per 10 minutes)")
    } else {
      console.error("[Error] ✗ Failed to authenticate with the session cookie")
      console.error(
        "[Error] Check the cookie in REDDIT_SESSION_COOKIE or REDDIT_SESSION_COOKIE_FILE; it may be signed out or expired",
      )
      process.exit(1)
    }
  } else if (authMode === "anonymous" || !hasCredentials) {
    console.error("[Setup] Keyless mode — no OAuth credentials detected.")
    console.error("[Setup] Reads come from the Arctic Shift archive (a free third-party Reddit archive; scores lag).")
    console.error("[Setup] Existing REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET still give live data (60-100 req/min).")
    console.error("[Setup] Reddit takes no new API access requests and closes its public API in March 2027.")
    console.error("[Setup] See: https://github.com/jordanburke/reddit-mcp-server#reddit-is-closing-its-public-api")
  } else {
    console.error("[Setup] Testing Reddit API connection...")
    const isConnected = await client.checkAuthentication()

    if (isConnected) {
      console.error("[Setup] ✓ Reddit API connection successful")
      console.error("[Setup] Using OAuth Reddit API (60-100 req/min)")
    } else if (authMode === "authenticated") {
      console.error("[Error] ✗ Failed to connect to Reddit API")
      console.error("[Error] Please check your REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET")
      process.exit(1)
    } else {
      // In auto mode a bad secret or a Reddit outage must not kill the server: it still lists its tools,
      // and each OAuth call retries authentication and returns the error to the caller.
      console.error("[Warning] ✗ Could not authenticate with the Reddit API; starting anyway")
      console.error("[Warning] Check REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET. Tool calls retry and report the error")
      console.error("[Warning] Set REDDIT_AUTH_MODE=authenticated to exit on this instead")
    }
  }

  if (usesSession) {
    console.error(
      sessionWrites === "on"
        ? "[Setup] Write operations enabled (REDDIT_SESSION_WRITES=on): tools can post, edit, save and delete as your account"
        : "[Setup] Read-only mode. Set REDDIT_SESSION_WRITES=on to enable write operations",
    )
  } else if (username !== undefined && password !== undefined) {
    console.error(`[Setup] ✓ User credentials set for: ${username}`)
    console.error("[Setup] Write operations enabled (posting, replying, editing, deleting)")
  } else {
    console.error("[Setup] Read-only mode (no user credentials)")
    console.error("[Setup] For write operations, set REDDIT_USERNAME and REDDIT_PASSWORD")
  }

  // Log safe mode status
  if (safeModeConfig.enabled) {
    console.error(`[Setup] ✓ Safe mode enabled: ${safeModeConfig.mode}`)
    console.error(`[Setup]   - Write delay: ${safeModeConfig.writeDelayMs}ms between operations`)
    console.error(`[Setup]   - Duplicate detection: enabled (tracking last ${safeModeConfig.maxRecentHashes} items)`)
  } else {
    console.error(
      "[Setup] Safe mode: off (explicitly disabled — ensure compliance with Reddit's Responsible Builder Policy)",
    )
  }

  // Log bot disclosure status
  if (botDisclosureConfig.enabled) {
    console.error("[Setup] ✓ Bot disclosure: enabled (automated content will include bot footer)")
  } else {
    console.error("[Setup] Bot disclosure: off")
    console.error("[Setup] For Reddit policy compliance, consider REDDIT_BOT_DISCLOSURE=auto")
  }
}

const transportType = readEnv("TRANSPORT_TYPE").getOrElse(() => "stdio")
const useHttp = transportType === "httpStream" || transportType === "http"

const httpAccess = createHttpAccess({ tokenVariable: "OAUTH_TOKEN", risk: "including posting and deleting" })

function logHttpAccess(host: string): void {
  httpAccess.describe(host).forEach((line) => console.error(line))
  // .env.example and the Docker examples shipped OAUTH_ENABLED=false up to 2.2.0, so honoring it would leave
  // everyone who copied them open.
  if (readEnv("OAUTH_ENABLED").getOrElse(() => "true") !== "true") {
    console.error("[Auth] OAUTH_ENABLED does not turn the token off. See HTTP_ALLOW_UNAUTHENTICATED in the README.")
  }
}

const server = createServer({
  name: "reddit-mcp-server",
  version: VERSION,
  instructions: `A comprehensive Reddit MCP server that provides tools for interacting with Reddit API.

Available capabilities:
- Fetch Reddit posts, comments, and user information
- Get subreddit details and statistics
- Search Reddit content across posts and subreddits
- Create posts and reply to posts/comments (with authentication)
- Edit your own posts and comments (with authentication)
- Save or unsave posts and comments (with authentication)
- Delete your own posts and comments (with authentication)
- Analyze engagement metrics and community insights

For write operations (posting, replying, editing, deleting), configure REDDIT_USERNAME and REDDIT_PASSWORD, or a web session (REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE and REDDIT_SESSION_WRITES=on). Session mode is read-only unless REDDIT_SESSION_WRITES=on. It is used at the user's own risk: Reddit may suspend or permanently ban the account.

IMPORTANT - Reddit Responsible Builder Policy compliance:
- Data retrieved via these tools must NOT be used for AI model training without Reddit's written approval
- Data must NOT be sold, licensed, or commercially redistributed
- Do NOT attempt to de-anonymize or re-identify Reddit users
- Do NOT post identical or substantially similar content across multiple subreddits
- Do NOT use these tools to manipulate votes, karma, or circumvent Reddit safety mechanisms
- All bot-generated content must clearly disclose its automated nature
- Bots must NOT send private/direct messages without explicit user consent
For details: https://support.reddithelp.com/hc/en-us/articles/42728983564564-Responsible-Builder-Policy`,

  // Checks HTTP requests only: stdio has no request, and always passes.
  authenticate: httpAccess.authenticate,
  // test_reddit_mcp_server already reports server health; keep the tool list to Reddit's tools.
  enableIntrospection: false,
  // Keep /health and /health/detail; FastMCP served no /info or /dashboard.
  enableInfoEndpoint: false,
  enableDashboard: false,
  // FastMCP pinged HTTP clients every 5s. Keepalive frames stop an idle-timeout proxy from cutting a
  // tool call that waits out Reddit's rate-limit retries (up to 60s each).
  streamKeepalive: { enabled: useHttp },
})

// Test tool
server.addTool({
  name: "test_reddit_mcp_server",
  description:
    'Health check for the Reddit MCP server. Read-only and side-effect-free — inspects local configuration only and makes no Reddit API calls. Returns the server version, whether the Reddit client is initialized, whether OAuth credentials or a web session are present, and whether write access is configured. Use this first to diagnose setup/auth problems. Do NOT use it to check Reddit\'s own status or connectivity — it never contacts Reddit. A "✗ Write Access" result means the write tools (create_post, reply_to_post, edit_*, delete_*) will fail.',
  annotations: {
    title: "Test Reddit MCP Server",
    readOnlyHint: true,
    openWorldHint: false,
  },
  parameters: z.object({}),
  execute: () => {
    const client = getRedditClient()
    const hasAuth = client.fold(
      () => "✗",
      () => "✓",
    )
    const writeAccess = client.fold(
      () => hasUserCredentials(),
      (c) => hasWriteAccess(c),
    )
      ? "✓"
      : "✗"

    return Promise.resolve(`Reddit MCP Server Status:
- Server: ✓ Running
- Reddit Client: ${hasAuth} ${client.fold(
      () => "Not initialized",
      () => "Initialized",
    )}
- Read Source: ${client.fold(
      () => "Unknown",
      (c) =>
        c.keyless
          ? "Keyless (Arctic Shift archive; scores lag)"
          : c.isSession
            ? "Web session (browser cookie)"
            : "Reddit API (OAuth)",
    )}
- Write Access: ${writeAccess} ${writeAccess === "✓" ? "Available" : "Read-only mode"}
- Version: ${VERSION}

Ready to handle Reddit API requests!`)
  },
})

// User tools
server.addTool({
  name: "get_user_info",
  description:
    "Get a public profile for any Reddit user: comment/post/total karma, account age and status flags, plus a short activity analysis and engagement tips. Read-only; works without credentials via the Arctic Shift archive (scores lag). Returns profile stats only — use get_user_posts / get_user_comments for their actual content. Use get_me instead for your own authenticated account; do NOT expect private fields here, as only public data is returned.",
  annotations: {
    title: "Get User Info",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    username: z
      .string()
      .describe("The target user's Reddit username, without the u/ prefix (e.g. 'spez', not 'u/spez')."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    const result = await client.getUser(args.username)
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to get user info: ${err.message}`),
      (user) => {
        const formattedUser = formatUserInfo(user)

        return `# User Information: u/${formattedUser.username}

## Profile Overview
- Username: u/${formattedUser.username}
- Karma:
  - Comment Karma: ${formattedUser.karma.commentKarma.toLocaleString()}
  - Post Karma: ${formattedUser.karma.postKarma.toLocaleString()}
  - Total Karma: ${formattedUser.karma.totalKarma.toLocaleString()}
- Account Status: ${client.keyless ? "Unknown (not in the archive)" : formattedUser.accountStatus.join(", ")}
- Account Created: ${client.keyless && user.createdUtc === 0 ? "Unknown (no archived activity)" : formattedUser.accountCreated}
- Profile URL: ${formattedUser.profileUrl}

## Activity Analysis
- ${formattedUser.activityAnalysis.replace(/\n {2}- /g, "\n- ")}

## Recommendations
- ${formattedUser.recommendations.replace(/\n {2}- /g, "\n- ")}${
          client.keyless ? "\n\n> Account Created is estimated from the user's first archived post or comment." : ""
        }${archiveDisclaimer(client)}`
      },
    )
  },
})

server.addTool({
  name: "get_me",
  description:
    "Get the authenticated user's own profile (karma, account age, status flags). Read-only, but requires user credentials (REDDIT_USERNAME/REDDIT_PASSWORD) or a web session (REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE). Use this instead of get_user_info when you need the current account rather than an arbitrary user. Do NOT use it to look up other users — it always returns the logged-in account.",
  annotations: {
    title: "Get My Account",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({}),
  execute: async () => {
    const client = unwrapClient()

    const result = await client.getMe()
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to get authenticated user: ${err.message}`),
      (user) => {
        const formattedUser = formatUserInfo(user)

        return `# Your Account: u/${formattedUser.username}

## Profile Overview
- Username: u/${formattedUser.username}
- Karma:
  - Comment Karma: ${formattedUser.karma.commentKarma.toLocaleString()}
  - Post Karma: ${formattedUser.karma.postKarma.toLocaleString()}
  - Total Karma: ${formattedUser.karma.totalKarma.toLocaleString()}
- Account Status: ${formattedUser.accountStatus.join(", ")}
- Account Created: ${formattedUser.accountCreated}
- Profile URL: ${formattedUser.profileUrl}`
      },
    )
  },
})

server.addTool({
  name: "get_my_overview",
  description:
    "Get the authenticated user's own recent activity — posts and comments interleaved, newest first. Read-only but requires user credentials (REDDIT_USERNAME/REDDIT_PASSWORD) or a web session (REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE). Returns up to `limit` items plus an `after` cursor for the next page. Use get_my_saved for saved items, or get_user_posts / get_user_comments for another user. Do NOT use this to fetch a specific post's thread — use get_post_comments.",
  annotations: {
    title: "Get My Overview",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    limit: z.number().min(1).max(100).default(25).describe("How many activity items to return, 1–100 (default 25)."),
    after: z
      .string()
      .optional()
      .describe("Forward pagination cursor: the `after` value returned by a previous call. Omit for the first page."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    const result = await client.getMyOverview({ limit: args.limit, after: args.after })
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to get your overview: ${err.message}`),
      (content) => formatUserContent("Your Overview", content),
    )
  },
})

server.addTool({
  name: "get_my_saved",
  description:
    "Get the authenticated user's saved posts and comments (private to the account). Read-only but requires user credentials (REDDIT_USERNAME/REDDIT_PASSWORD) or a web session (REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE). Returns up to `limit` items plus an `after` pagination cursor. Use get_my_overview for your authored activity. Do NOT use this for another user — saved items are private and have no cross-user equivalent.",
  annotations: {
    title: "Get My Saved",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    limit: z.number().min(1).max(100).default(25).describe("How many saved items to return, 1–100 (default 25)."),
    after: z
      .string()
      .optional()
      .describe("Forward pagination cursor: the `after` value returned by a previous call. Omit for the first page."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    const result = await client.getMySaved({ limit: args.limit, after: args.after })
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to get saved content: ${err.message}`),
      (content) => formatUserContent("Your Saved Content", content),
    )
  },
})

server.addTool({
  name: "get_user_posts",
  description:
    "Get posts submitted by a specific user, with sort (new/hot/top) and time filter. Read-only; works without credentials via the Arctic Shift archive, newest first and without scores or comment counts. Returns a page of posts (title, subreddit, score, upvote ratio, comment count, permalink) plus an `after` cursor for paging. Use get_user_comments for their comments, or get_user_info for karma/profile stats. Do NOT use this to search a subreddit — use search_reddit or browse_subreddit.",
  annotations: {
    title: "Get User Posts",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    username: z.string().describe("The author's Reddit username, without the u/ prefix (e.g. 'spez')."),
    sort: z
      .enum(["new", "hot", "top"])
      .default("new")
      .describe(
        "Ordering: 'new' (most recent), 'hot' (currently active), or 'top' (highest score within `time_filter`). Default 'new'.",
      ),
    time_filter: z
      .enum(["hour", "day", "week", "month", "year", "all"])
      .default("all")
      .describe("Time window for scoring; only applies when sort='top'. Ignored for 'new'/'hot'. Default 'all'."),
    limit: z.number().min(1).max(100).default(10).describe("How many posts to return, 1–100 (default 10)."),
    after: z
      .string()
      .optional()
      .describe("Forward pagination cursor: the `after` value from a previous call. Omit for the first page."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    const result = await client.getUserPosts(args.username, {
      sort: args.sort,
      timeFilter: args.time_filter,
      limit: args.limit,
      after: args.after,
    })

    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to get user posts: ${err.message}`),
      (page) => {
        const posts = page.items
        if (posts.length === 0) {
          return `No posts found for u/${args.username} with the specified filters.`
        }

        const postSummaries = posts
          .map((post, index) => {
            const flags: ReadonlyArray<string> = [
              ...(post.over18 ? ["**NSFW**"] : []),
              ...(post.spoiler === true ? ["**Spoiler**"] : []),
            ]

            return [
              `### ${index + 1}. ${[post.title, ...flags].join(" ")}`,
              `- Subreddit: r/${post.subreddit}`,
              ...postStatsLines(post.score, post.upvoteRatio, post.numComments, page.source),
              `- Posted: ${formatTimestamp(post.createdUtc)}`,
              `- Link: https://reddit.com${post.permalink}`,
            ].join("\n")
          })
          .join("\n\n")

        return `# Posts by u/${args.username} (${args.sort} - ${args.time_filter})

${postSummaries}${nextPageHint(page.after)}${sourceDisclaimer(page)}`
      },
    )
  },
})

server.addTool({
  name: "get_user_comments",
  description:
    "Get comments made by a specific user, with sort (new/hot/top) and time filter. Read-only; works without credentials via the Arctic Shift archive, newest first and without scores. Returns a page of comments (subreddit, parent post title, body excerpt, score, permalink) plus an `after` cursor. Use get_user_posts for their submissions, or get_user_info for karma/profile stats. Do NOT use this to read one post's thread — use get_post_comments.",
  annotations: {
    title: "Get User Comments",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    username: z.string().describe("The author's Reddit username, without the u/ prefix (e.g. 'spez')."),
    sort: z
      .enum(["new", "hot", "top"])
      .default("new")
      .describe(
        "Ordering: 'new' (most recent), 'hot' (currently active), or 'top' (highest score within `time_filter`). Default 'new'.",
      ),
    time_filter: z
      .enum(["hour", "day", "week", "month", "year", "all"])
      .default("all")
      .describe("Time window for scoring; only applies when sort='top'. Ignored for 'new'/'hot'. Default 'all'."),
    limit: z.number().min(1).max(100).default(10).describe("How many comments to return, 1–100 (default 10)."),
    after: z
      .string()
      .optional()
      .describe("Forward pagination cursor: the `after` value from a previous call. Omit for the first page."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    const result = await client.getUserComments(args.username, {
      sort: args.sort,
      timeFilter: args.time_filter,
      limit: args.limit,
      after: args.after,
    })

    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to get user comments: ${err.message}`),
      (page) => {
        const comments = page.items
        if (comments.length === 0) {
          return `No comments found for u/${args.username} with the specified filters.`
        }

        const commentSummaries = comments
          .map((comment, index) => {
            const formatted = formatCommentInfo(comment, 300)

            const flags = [...(comment.edited ? ["*(edited)*"] : []), ...(comment.isSubmitter ? ["**OP**"] : [])]

            return `### ${index + 1}. Comment ${flags.join(" ")}
In r/${comment.subreddit} on "${comment.submissionTitle}"

> ${formatted.content}

${page.source === "arctic" ? "" : `- Score: ${comment.score.toLocaleString()}\n`}- Posted: ${formatTimestamp(comment.createdUtc)}
- Link: ${formatted.link}`
          })
          .join("\n\n")

        return `# Comments by u/${args.username} (${args.sort} - ${args.time_filter})

${commentSummaries}${nextPageHint(page.after)}${sourceDisclaimer(page)}`
      },
    )
  },
})

// Post tools
server.addTool({
  name: "get_reddit_post",
  description:
    "Get a single post by subreddit + post id: title, author, self-text or link content, score, upvote ratio, comment count, flair/flags, and an engagement analysis. Read-only; works without credentials via the Arctic Shift archive, which omits the score, upvote ratio, comment count and engagement analysis. Returns the post only — use get_post_comments for its comment thread. Do NOT use this to list a subreddit's posts (use browse_subreddit / get_top_posts) or to find posts by keyword (use search_reddit).",
  annotations: {
    title: "Get Reddit Post",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    subreddit: z.string().describe("The subreddit the post lives in, without the r/ prefix (e.g. 'programming')."),
    post_id: z
      .string()
      .describe(
        "Base36 post id — the segment after /comments/ in a permalink like reddit.com/r/<sub>/comments/<post_id>/... (e.g. '1abc23'). With or without a t3_ prefix.",
      ),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    const result = await client.getPost(args.post_id, args.subreddit)
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to get post: ${err.message}`),
      (post) => {
        const formattedPost = formatPostInfo(post)

        return `# Post from r/${formattedPost.subreddit}

## Post Details
- Title: ${formattedPost.title}
- Type: ${formattedPost.type}
- Author: u/${formattedPost.author}

## Content
${formattedPost.content}

## Stats
${
  client.keyless
    ? "- Not shown: the archive's scores and comment counts lag, and are often 0 or 1 on recent posts."
    : `- Score: ${formattedPost.stats.score.toLocaleString()}
- Upvote Ratio: ${(formattedPost.stats.upvoteRatio * 100).toFixed(1)}%
- Comments: ${formattedPost.stats.comments.toLocaleString()}`
}

## Metadata
- Posted: ${formattedPost.metadata.posted}
- Flags: ${formattedPost.metadata.flags.length > 0 ? formattedPost.metadata.flags.join(", ") : "None"}
- Flair: ${formattedPost.metadata.flair}

## Links
- Full Post: ${formattedPost.links.fullPost}
- Short Link: ${formattedPost.links.shortLink}

${
  // The analysis reads the same lagging stats, so archive mode leaves it out.
  client.keyless ? "" : `## Engagement Analysis\n- ${formattedPost.engagementAnalysis.replace(/\n {2}- /g, "\n- ")}\n\n`
}## Best Time to Engage
${formattedPost.bestTimeToEngage}${archiveDisclaimer(client)}`
      },
    )
  },
})

server.addTool({
  name: "get_top_posts",
  description:
    "Get the top-scoring posts from a subreddit — or from the authenticated home feed if no subreddit is given — within a time window (hour…all). Read-only; without credentials, it needs a subreddit and returns the Arctic Shift archive's newest posts, with no ranking or scores. Returns a page of posts plus an `after` cursor. This is a shortcut for the 'top' sort; use browse_subreddit for hot/new/rising/controversial, or search_reddit to find posts by keyword.",
  annotations: {
    title: "Get Top Posts",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    subreddit: z
      .string()
      .optional()
      .describe(
        "Subreddit to read, without the r/ prefix (e.g. 'science'). Omit to use the authenticated home feed (requires credentials).",
      ),
    time_filter: z
      .enum(["hour", "day", "week", "month", "year", "all"])
      .default("week")
      .describe("Time window the 'top' ranking is computed over (e.g. 'day' = top today). Default 'week'."),
    limit: z.number().min(1).max(100).default(10).describe("How many posts to return, 1–100 (default 10)."),
    after: z
      .string()
      .optional()
      .describe("Forward pagination cursor: the `after` value from a previous call. Omit for the first page."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    const result = await client.getTopPosts(args.subreddit ?? "", args.time_filter, args.limit, args.after)
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to get top posts: ${err.message}`),
      (page) => {
        const posts = page.items
        if (posts.length === 0) {
          const location = Option(args.subreddit).fold(
            () => "home feed",
            (sr) => `r/${sr}`,
          )
          return `No posts found in ${location} for the specified time period.`
        }

        const postSummaries = posts
          .map(formatPostInfo)
          .map((post, index) => formatPostSummary(post, index, page.source))
          .join("\n\n")

        const location = Option(args.subreddit).fold(
          () => "Home Feed",
          (sr) => `r/${sr}`,
        )
        return `${listingHeading(page, location, `Top Posts from ${location} (${args.time_filter})`)}

${postSummaries}${nextPageHint(page.after)}${sourceDisclaimer(page)}`
      },
    )
  },
})

server.addTool({
  name: "browse_subreddit",
  description:
    "Browse a subreddit — or the authenticated home feed when no subreddit is given — by sort order: hot, new, top, rising, or controversial. Read-only; without credentials, it needs a subreddit and returns the Arctic Shift archive's newest posts, with no ranking or scores. `time_filter` applies only to the top and controversial sorts. Returns a page of posts plus an `after` cursor. Use get_top_posts as a shortcut for the top sort, or search_reddit to find posts by keyword rather than by feed order.",
  annotations: {
    title: "Browse Subreddit",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    subreddit: z
      .string()
      .optional()
      .describe(
        "Subreddit to browse, without the r/ prefix (e.g. 'news'). Omit to use the authenticated home feed (requires credentials).",
      ),
    sort: z
      .enum(["hot", "new", "top", "rising", "controversial"])
      .default("hot")
      .describe(
        "Feed ordering: 'hot' (default), 'new', 'rising', 'top', or 'controversial'. 'top'/'controversial' honor `time_filter`.",
      ),
    time_filter: z
      .enum(["hour", "day", "week", "month", "year", "all"])
      .default("week")
      .describe("Time window; only applies to sort='top' or 'controversial'. Ignored otherwise. Default 'week'."),
    limit: z.number().min(1).max(100).default(10).describe("How many posts to return, 1–100 (default 10)."),
    after: z
      .string()
      .optional()
      .describe("Forward pagination cursor: the `after` value from a previous call. Omit for the first page."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    const result = await client.browseSubreddit(
      args.subreddit ?? "",
      args.sort,
      args.time_filter,
      args.limit,
      args.after,
    )
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to browse subreddit: ${err.message}`),
      (page) => {
        const posts = page.items
        const location = Option(args.subreddit).fold(
          () => "home feed",
          (sr) => `r/${sr}`,
        )
        if (posts.length === 0) {
          return `No posts found in ${location}.`
        }

        const postSummaries = posts
          .map(formatPostInfo)
          .map((post, index) => formatPostSummary(post, index, page.source))
          .join("\n\n")

        const timeSuffix = args.sort === "top" || args.sort === "controversial" ? `, ${args.time_filter}` : ""
        const heading = location === "home feed" ? "Home Feed" : location
        return `${listingHeading(page, heading, `${args.sort} posts from ${heading} (${args.sort}${timeSuffix})`)}

${postSummaries}${nextPageHint(page.after)}${sourceDisclaimer(page)}`
      },
    )
  },
})

// Subreddit tools
server.addTool({
  name: "get_subreddit_info",
  description:
    "Get a subreddit's profile: title, description, subscriber and active-user counts, creation date, flags, wiki/link URLs, plus a community analysis and posting tips. Read-only; works without credentials via the Arctic Shift archive (scores lag). Returns metadata about the community itself — use browse_subreddit / get_top_posts for its posts, or get_subreddit_rules for its posting rules. Do NOT use this to find subreddits by topic — use search_reddit with type='sr'.",
  annotations: {
    title: "Get Subreddit Info",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    subreddit_name: z.string().describe("The subreddit name, without the r/ prefix (e.g. 'askscience')."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    const result = await client.getSubredditInfo(args.subreddit_name)
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to get subreddit info: ${err.message}`),
      (subreddit) => {
        const formattedSubreddit = formatSubredditInfo(subreddit)

        return `# Subreddit Information: r/${formattedSubreddit.name}

## Overview
- Name: r/${formattedSubreddit.name}
- Title: ${formattedSubreddit.title}
- Subscribers: ${formattedSubreddit.stats.subscribers.toLocaleString()}
- Active Users: ${
          typeof formattedSubreddit.stats.activeUsers === "number"
            ? formattedSubreddit.stats.activeUsers.toLocaleString()
            : formattedSubreddit.stats.activeUsers
        }

## Description
${formattedSubreddit.description.short}

## Detailed Description
${formattedSubreddit.description.full}

## Metadata
- Created: ${formattedSubreddit.metadata.created}
- Flags: ${formattedSubreddit.metadata.flags.join(", ")}

## Links
- Subreddit: ${formattedSubreddit.links.subreddit}
- Wiki: ${formattedSubreddit.links.wiki}

## Community Analysis
- ${formattedSubreddit.communityAnalysis.replace(/\n {2}- /g, "\n- ")}

## Engagement Tips
- ${formattedSubreddit.engagementTips.replace(/\n {2}- /g, "\n- ")}${archiveDisclaimer(client)}`
      },
    )
  },
})

server.addTool({
  name: "get_subreddit_rules",
  description:
    "Get a subreddit's posting rules (each rule's name, what it applies to, and its description). Read-only; works without credentials via the Arctic Shift archive (scores lag). Returns the rules list, or a note when the subreddit lists none. Call this before create_post to check requirements and avoid auto-removal. For available post flairs use get_post_flairs instead.",
  annotations: {
    title: "Get Subreddit Rules",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    subreddit_name: z.string().describe("The subreddit name, without the r/ prefix (e.g. 'AskReddit')."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    const result = await client.getSubredditRules(args.subreddit_name)
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to get subreddit rules: ${err.message}`),
      (rules) => {
        if (rules.length === 0) {
          return `r/${args.subreddit_name} has no listed subreddit-specific rules.`
        }

        const ruleList = rules
          .map((rule, index) => {
            const applies = rule.kind === "all" ? "posts & comments" : `${rule.kind}s`
            const detail = rule.description.trim() === "" ? "" : `\n${rule.description.trim()}`
            return `### ${index + 1}. ${rule.shortName} _(applies to ${applies})_${detail}`
          })
          .join("\n\n")

        return `# Posting Rules for r/${args.subreddit_name}

${ruleList}${archiveDisclaimer(client)}`
      },
    )
  },
})

server.addTool({
  name: "get_post_flairs",
  description:
    "List a subreddit's selectable link flairs (flair text + flair_id) for use with create_post. Read-only, but requires user credentials or a web session (REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE); many subreddits expose flairs only to members, so this can 403 or return empty without credentials. Pass a returned flair_id (and flair_text for text-editable flairs) to create_post. For the subreddit's posting rules use get_subreddit_rules instead.",
  annotations: {
    title: "Get Post Flairs",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    subreddit_name: z.string().describe("The subreddit name, without the r/ prefix (e.g. 'gadgets')."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    const result = await client.getPostFlairs(args.subreddit_name)
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to get post flairs: ${err.message}`),
      (flairs) => {
        if (flairs.length === 0) {
          return `r/${args.subreddit_name} has no selectable link flairs (or none are visible to this account).`
        }

        const flairList = flairs
          .map((flair) => {
            const editable = flair.textEditable === true ? " _(text editable)_" : ""
            return `- ${flair.text}${editable} — \`flair_id: ${flair.id}\``
          })
          .join("\n")

        return `# Available Link Flairs for r/${args.subreddit_name}

${flairList}

Pass the desired \`flair_id\` to \`create_post\`.`
      },
    )
  },
})

server.addTool({
  name: "get_trending_subreddits",
  description:
    "Get the subreddits Reddit is currently featuring as trending/popular. Read-only, no parameters; requires OAuth credentials. Returns a list of subreddit names that changes through the day (cached briefly server-side). To find subreddits by keyword instead of by trend, use search_reddit with type='sr'.",
  annotations: {
    title: "Get Trending Subreddits",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({}),
  execute: async () => {
    const client = unwrapClient()

    const result = await client.getTrendingSubreddits()
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to get trending subreddits: ${err.message}`),
      (trendingSubreddits) => `# Trending Subreddits

${trendingSubreddits.map((subreddit, index) => `${index + 1}. r/${subreddit}`).join("\n")}`,
    )
  },
})

// Search tools
server.addTool({
  name: "search_reddit",
  description:
    "Search Reddit for posts — or subreddits/users via `type` — optionally scoped to one subreddit, with sort and time filters. Read-only. Without credentials it uses the Arctic Shift archive, which needs `subreddit` for post search, matches subreddit names by prefix, cannot search users, and omits scores and comment counts. Returns a page of results (title, subreddit, author, score, comments, link) plus an `after` cursor for paging. Use this to find content by keyword; use browse_subreddit / get_top_posts to list a known subreddit's feed instead.",
  annotations: {
    title: "Search Reddit",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    query: z
      .string()
      .describe(
        "Search terms; supports Reddit operators (quotes for exact phrases, author:name, self:yes). Must be non-empty.",
      ),
    subreddit: z
      .string()
      .optional()
      .describe(
        "Restrict results to this subreddit, without the r/ prefix (e.g. 'python'). Omit to search all of Reddit.",
      ),
    sort: z
      .enum(["relevance", "hot", "top", "new", "comments"])
      .default("relevance")
      .describe(
        "Sort order. Prefer 'relevance' (default) for finding posts about a topic. Use 'top'/'hot' only for what's currently popular and 'new' for the latest — these rank by karma/recency and, especially combined with a narrow time_filter, can surface loosely-matching posts over the best topical results.",
      ),
    time_filter: z
      .enum(["hour", "day", "week", "month", "year", "all"])
      .default("all")
      .describe("Restrict to results from this recent window (e.g. 'week'). Default 'all' (no time limit)."),
    limit: z.number().min(1).max(100).default(10).describe("How many results to return, 1–100 (default 10)."),
    type: z
      .enum(["link", "sr", "user"])
      .default("link")
      .describe("What to search for: 'link' = posts (default), 'sr' = subreddits, 'user' = users."),
    after: z
      .string()
      .optional()
      .describe("Forward pagination cursor: the `after` value from a previous call. Omit for the first page."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    if (args.query.trim() === "") {
      return toolError("Search query cannot be empty")
    }

    const result = await client.searchReddit(args.query, {
      subreddit: args.subreddit,
      sort: args.sort,
      timeFilter: args.time_filter,
      limit: args.limit,
      type: args.type,
      after: args.after,
    })

    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to search: ${err.message}`),
      (page) => {
        const posts = page.items
        if (posts.length === 0) {
          const searchLocation = Option(args.subreddit).fold(
            () => "",
            (sr) => ` in r/${sr}`,
          )
          return `No results found for "${args.query}"${searchLocation}.`
        }

        const searchResults = posts
          .map((post, index) => formatSearchResult(post, index, args.type, page.source))
          .join("\n\n")

        const searchLocation = Option(args.subreddit).fold(
          () => "",
          (sr) => ` in r/${sr}`,
        )
        return `# Reddit Search Results for: "${args.query}"${searchLocation}

Sorted by: ${page.source !== "arctic" ? args.sort : args.type === "sr" ? "subscribers (archive)" : "newest first (archive)"} | Time: ${args.time_filter} | Type: ${args.type}

${searchResults}${nextPageHint(page.after)}${sourceDisclaimer(page)}`
      },
    )
  },
})

// Write tools (require user authentication)
server.addTool({
  name: "create_post",
  description:
    "Create a new text or link post in a subreddit. Mutating and NOT idempotent — each call publishes a separate post. Requires REDDIT_USERNAME and REDDIT_PASSWORD, or a web session (REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE and REDDIT_SESSION_WRITES=on); fails without one. Returns the new post's id and URL. Check get_subreddit_rules and get_post_flairs first, since many subreddits require a flair or reject certain content. WARNING: rapid posting or duplicate content may trigger Reddit's spam detection and account bans — enable REDDIT_SAFE_MODE=standard for rate limiting and duplicate detection.",
  annotations: {
    title: "Create Post",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  parameters: z.object({
    subreddit: z.string().describe("Target subreddit, without the r/ prefix (e.g. 'test')."),
    title: z.string().describe("Post title (cannot be edited after creation)."),
    content: z
      .string()
      .describe(
        "For a self post (is_self=true): the body text, Reddit markdown supported. For a link post (is_self=false): the destination URL.",
      ),
    is_self: z
      .boolean()
      .default(true)
      .describe(
        "true = text/self post using `content` as the body (default); false = link post using `content` as the URL.",
      ),
    flair_id: z
      .string()
      .optional()
      .describe(
        "Link flair template id from get_post_flairs; many subreddits require one or the post is auto-removed.",
      ),
    flair_text: z
      .string()
      .optional()
      .describe("Custom flair text, allowed only for flairs whose template is text-editable."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    if (!hasWriteAccess(client)) {
      return toolError(writeAccessError(client))
    }

    const result = await client.createPost(
      args.subreddit,
      args.title,
      args.content,
      args.is_self,
      args.flair_id,
      args.flair_text,
    )
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to create post: ${err.message}`),
      (post) => {
        const formattedPost = formatPostInfo(post)

        return `# Post Created Successfully

## Post Details
- Title: ${formattedPost.title}
- Subreddit: r/${formattedPost.subreddit}
- Type: ${formattedPost.type}
- Link: ${formattedPost.links.fullPost}

Your post has been successfully submitted to r/${formattedPost.subreddit}.`
      },
    )
  },
})

server.addTool({
  name: "reply_to_post",
  description:
    "Post a reply to an existing post or comment. Mutating and NOT idempotent — each call adds a new comment. Requires REDDIT_USERNAME and REDDIT_PASSWORD, or a web session (REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE and REDDIT_SESSION_WRITES=on). The parent is identified by its thing id — t3_ for a post, t1_ for a comment — so this creates both top-level and nested replies. Returns the new comment's id. Use edit_comment to change a reply you already posted. WARNING: rapid or duplicate replies may trigger Reddit's spam detection; enable REDDIT_SAFE_MODE=standard for rate limiting and duplicate detection.",
  annotations: {
    title: "Reply to Post or Comment",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  parameters: z.object({
    post_id: z
      .string()
      .describe(
        "Parent thing id to reply under: t3_<id> for a post (creates a top-level comment) or t1_<id> for a comment (creates a nested reply).",
      ),
    content: z.string().describe("Reply body text; Reddit markdown supported."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    if (!hasWriteAccess(client)) {
      return toolError(writeAccessError(client))
    }

    const result = await client.replyToPost(args.post_id, args.content)
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to reply: ${err.message}`),
      (comment) => `# Reply Posted Successfully

## Comment Details
- Posted to: ${args.post_id}
- Author: u/${comment.author}
- Comment ID: ${comment.id}

Your reply has been successfully posted.`,
    )
  },
})

server.addTool({
  name: "delete_post",
  description:
    "Permanently delete one of your own posts. Mutating and destructive but idempotent — deleting an already-deleted post is a no-op. Requires REDDIT_USERNAME and REDDIT_PASSWORD, or a web session (REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE and REDDIT_SESSION_WRITES=on), and only works on posts authored by the authenticated account. Only affects the post you name; use delete_comment for comments. WARNING: this cannot be undone — the content is removed, though the post id remains.",
  annotations: {
    title: "Delete Post",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    thing_id: z
      .string()
      .describe(
        "The post to delete: a full thing id 't3_<id>' or just the base36 post id '<id>' (the 't3_' prefix is added automatically). Must be a post you authored.",
      ),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    if (!hasWriteAccess(client)) {
      return toolError(writeAccessError(client))
    }

    const result = await client.deletePost(args.thing_id)
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to delete post: ${err.message}`),
      () => `# Post Deleted Successfully

The post ${args.thing_id} has been permanently deleted from Reddit.

**Note**: This action cannot be undone. The post content has been removed and cannot be recovered.`,
    )
  },
})

server.addTool({
  name: "delete_comment",
  description:
    "Permanently delete one of your own comments. Mutating and destructive but idempotent — deleting an already-deleted comment is a no-op. Requires REDDIT_USERNAME and REDDIT_PASSWORD, or a web session (REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE and REDDIT_SESSION_WRITES=on), and only works on comments authored by the authenticated account. Only affects the comment you name; use delete_post for posts. WARNING: this cannot be undone — the content is removed, though the comment id remains.",
  annotations: {
    title: "Delete Comment",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    thing_id: z
      .string()
      .describe(
        "The comment to delete: a full thing id 't1_<id>' or just the base36 comment id '<id>' (the 't1_' prefix is added automatically). Must be a comment you authored.",
      ),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    if (!hasWriteAccess(client)) {
      return toolError(writeAccessError(client))
    }

    const result = await client.deleteComment(args.thing_id)
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to delete comment: ${err.message}`),
      () => `# Comment Deleted Successfully

The comment ${args.thing_id} has been permanently deleted from Reddit.

**Note**: This action cannot be undone. The comment content has been removed and cannot be recovered.`,
    )
  },
})

server.addTool({
  name: "edit_post",
  description:
    'Replace the body text of one of your own self-text posts. Mutating and idempotent (same text → same result); it overwrites the previous body. Requires REDDIT_USERNAME and REDDIT_PASSWORD, or a web session (REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE and REDDIT_SESSION_WRITES=on), and works only on self posts you authored — titles and link posts cannot be edited. Adds an "edited" marker. Use create_post to make a new post, or edit_comment for comments. WARNING: rapid edits may trigger spam detection; enable REDDIT_SAFE_MODE for protection.',
  annotations: {
    title: "Edit Post",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    thing_id: z
      .string()
      .describe(
        "The post to edit: a full thing id 't3_<id>' or just the base36 post id '<id>' (the 't3_' prefix is added automatically). Must be a self-text post you authored.",
      ),
    new_text: z
      .string()
      .describe("Replacement body text; fully overwrites the current body. Reddit markdown supported."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    if (!hasWriteAccess(client)) {
      return toolError(writeAccessError(client))
    }

    const result = await client.editPost(args.thing_id, args.new_text)
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to edit post: ${err.message}`),
      () => `# Post Edited Successfully

The post ${args.thing_id} has been updated with your new content.

**Note**:
- Only self (text) posts can be edited
- Post titles cannot be edited
- Link posts cannot be edited
- An "edited" marker will appear on your post`,
    )
  },
})

server.addTool({
  name: "edit_comment",
  description:
    'Replace the text of one of your own comments. Mutating and idempotent (same text → same result); it overwrites the previous content. Requires REDDIT_USERNAME and REDDIT_PASSWORD, or a web session (REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE and REDDIT_SESSION_WRITES=on), and works only on comments you authored. Adds an "edited" marker. Use reply_to_post to add a new comment, or edit_post for posts. WARNING: rapid edits may trigger spam detection; enable REDDIT_SAFE_MODE for protection.',
  annotations: {
    title: "Edit Comment",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    thing_id: z
      .string()
      .describe(
        "The comment to edit: a full thing id 't1_<id>' or just the base36 comment id '<id>' (the 't1_' prefix is added automatically). Must be a comment you authored.",
      ),
    new_text: z
      .string()
      .describe("Replacement comment text; fully overwrites the current content. Reddit markdown supported."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    if (!hasWriteAccess(client)) {
      return toolError(writeAccessError(client))
    }

    const result = await client.editComment(args.thing_id, args.new_text)
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to edit comment: ${err.message}`),
      () => `# Comment Edited Successfully

The comment ${args.thing_id} has been updated with your new content.

**Note**: An "edited" marker will appear on your comment to show it has been modified.`,
    )
  },
})

server.addTool({
  name: "save_content",
  description:
    "Save a post or comment to your account (a private bookmark, listed by get_my_saved). Mutating but idempotent — saving an already-saved item is a no-op. Requires REDDIT_USERNAME and REDDIT_PASSWORD, or a web session (REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE and REDDIT_SESSION_WRITES=on); works on any post/comment you can see, not just your own. Accepts a full thing id (t3_ for a post, t1_ for a comment) — a bare id is treated as a post. Use unsave_content to undo.",
  annotations: {
    title: "Save Post or Comment",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    thing_id: z
      .string()
      .describe(
        "The post or comment to save: a full thing id 't3_<id>' (post) or 't1_<id>' (comment). A bare id is treated as a post.",
      ),
    category: z
      .string()
      .optional()
      .describe("Optional save category to file this under (Reddit Premium feature; ignored on other accounts)."),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    if (!hasWriteAccess(client)) {
      return toolError(writeAccessError(client))
    }

    const result = await client.saveContent(args.thing_id, args.category)
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to save content: ${err.message}`),
      () => `# Content Saved Successfully

${args.thing_id} has been saved to your account. Use get_my_saved to view your saved items.`,
    )
  },
})

server.addTool({
  name: "unsave_content",
  description:
    "Remove a post or comment from your saved items (undoes save_content). Mutating but idempotent — unsaving an item that isn't saved is a no-op. Requires REDDIT_USERNAME and REDDIT_PASSWORD, or a web session (REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE and REDDIT_SESSION_WRITES=on). Accepts a full thing id (t3_ for a post, t1_ for a comment) — a bare id is treated as a post.",
  annotations: {
    title: "Unsave Post or Comment",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    thing_id: z
      .string()
      .describe(
        "The post or comment to unsave: a full thing id 't3_<id>' (post) or 't1_<id>' (comment). A bare id is treated as a post.",
      ),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    if (!hasWriteAccess(client)) {
      return toolError(writeAccessError(client))
    }

    const result = await client.unsaveContent(args.thing_id)
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to unsave content: ${err.message}`),
      () => `# Content Unsaved Successfully

${args.thing_id} has been removed from your saved items.`,
    )
  },
})

// Comment tools
server.addTool({
  name: "get_post_comments",
  description:
    "Get the comment thread for a post (by post id + subreddit), sorted best/top/new/controversial/old/qa. Read-only; works without credentials via the Arctic Shift archive (scores lag). Returns the post header plus threaded comments (author, OP/edited badges, score, body, nesting depth) up to `limit`. Long threads are truncated with 'load more' stubs — expand those with get_more_comments. Use get_reddit_post for just the post body, not the thread.",
  annotations: {
    title: "Get Post Comments",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    post_id: z
      .string()
      .describe(
        "Base36 post id — the segment after /comments/ in a permalink (e.g. '1abc23'). With or without a t3_ prefix.",
      ),
    subreddit: z.string().describe("The subreddit the post lives in, without the r/ prefix (e.g. 'movies')."),
    sort: z
      .enum(["best", "top", "new", "controversial", "old", "qa"])
      .default("best")
      .describe("Comment ordering: 'best' (default), 'top', 'new', 'controversial', 'old', or 'qa' (Q&A)."),
    limit: z
      .number()
      .min(1)
      .max(500)
      .default(100)
      .describe(
        "Maximum comments to return, 1–500 (default 100). Deeply nested replies may still be truncated as 'load more' stubs.",
      ),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    if (args.post_id === "" || args.subreddit === "") {
      return toolError("post_id and subreddit are required")
    }

    const result = await client.getPostComments(args.post_id, args.subreddit, {
      sort: args.sort,
      limit: args.limit,
    })

    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to get comments: ${err.message}`),
      ({ post, comments, moreIds }) => {
        // Archive scores and counts lag, so the keyless header leaves them out.
        const statsLine = client.keyless
          ? ""
          : `- Score: ${post.score.toLocaleString()} | Comments: ${post.numComments.toLocaleString()}\n`
        const header = `# Comments for: ${post.title}

**Post by u/${post.author} in r/${post.subreddit}**
${statsLine}- Posted: ${formatTimestamp(post.createdUtc)}

---

`

        if (comments.length === 0) {
          return `${header}No comments found for this post.`
        }

        const commentSummaries = comments
          .map((comment) => {
            const indent = "└─".repeat(Math.min(comment.depth ?? 0, 3))
            const authorBadge = comment.isSubmitter ? " **[OP]**" : ""
            const editedBadge = comment.edited ? " *(edited)*" : ""

            return `${indent} **u/${comment.author}**${authorBadge}${editedBadge} (${comment.score.toLocaleString()} points)

${comment.body}

---`
          })
          .join("\n\n")

        // get_more_comments takes up to 100 ids per call (Reddit's /api/morechildren cap).
        const moreHint =
          moreIds.length > 0
            ? `\n\n**${moreIds.length} more comments are collapsed.** Expand them with get_more_comments: link_id="t3_${post.id}", comment_ids=${JSON.stringify(moreIds.slice(0, 100))}${moreIds.length > 100 ? " (first 100 shown)" : ""}`
            : ""
        const sortNote =
          client.keyless && args.sort !== "best" ? `\n\n> sort="${args.sort}" is not applied to archive comments.` : ""

        return header + commentSummaries + moreHint + sortNote + archiveDisclaimer(client)
      },
    )
  },
})

server.addTool({
  name: "get_more_comments",
  description:
    "Expand truncated 'load more comments' stubs in a thread. Read-only; works without credentials via the Arctic Shift archive (scores lag). Pass the post's link id and the comment ids from a 'more' node (surfaced by get_post_comments) to fetch those hidden comments; returns the expanded comments (author, body excerpt, score, link). Call get_post_comments first to obtain the thread and its 'more' node ids — do NOT invent ids.",
  annotations: {
    title: "Get More Comments",
    readOnlyHint: true,
    openWorldHint: true,
  },
  parameters: z.object({
    link_id: z
      .string()
      .describe("The parent post's link id (base36, with or without the t3_ prefix) that the stub belongs to."),
    comment_ids: z
      .array(z.string())
      .min(1)
      .describe(
        "Base36 comment ids to expand, taken from a 'more' node returned by get_post_comments (not arbitrary ids). Send at most 100 per call.",
      ),
  }),
  execute: async (args) => {
    const client = unwrapClient()

    const result = await client.getMoreComments(args.link_id, args.comment_ids)
    return result.fold<string | ContentResult>(
      (err) => toolError(`Failed to expand comments: ${err.message}`),
      (comments) => {
        if (comments.length === 0) {
          return "No additional comments were returned for those ids."
        }

        const commentList = comments
          .map((comment, index) => {
            const formatted = formatCommentInfo(comment, 300)
            const flags = [...(comment.edited ? ["*(edited)*"] : []), ...(comment.isSubmitter ? ["**OP**"] : [])]
            return `### ${index + 1}. u/${comment.author} ${flags.join(" ")}
> ${formatted.content}

- Score: ${comment.score.toLocaleString()}
- Link: ${formatted.link}`
          })
          .join("\n\n")

        return `# Expanded Comments (${comments.length})

${commentList}${archiveDisclaimer(client)}`
      },
    )
  },
})

// Initialize and start server
async function main() {
  await setupRedditClient()

  const port = parseInt(readEnv("PORT").getOrElse(() => "3000"))
  const host = readEnv("HOST").getOrElse(() => "127.0.0.1")

  if (useHttp) {
    console.error(`[Setup] Starting HTTP server on ${host}:${port}`)
    logHttpAccess(host)
    await server.start({
      transportType: "httpStream",
      httpStream: {
        port,
        host,
        endpoint: "/mcp",
        // Browser clients work only from the origins in HTTP_ALLOWED_ORIGINS. Never `true`: that allows any site.
        cors: httpAccess.cors,
      },
    })
    console.error(`[Setup] HTTP server ready at http://${host}:${port}/mcp`)
  } else {
    console.error("[Setup] Starting in stdio mode")
    if (process.stdin.isTTY) {
      console.error(
        "[Setup] ⚠ stdin is a terminal. This server speaks MCP JSON-RPC over stdio and expects an MCP client " +
          "(Claude Desktop, Claude Code, MCP Inspector) on the other end — typed input will cause JSON parse errors.",
      )
      console.error("[Setup]   Test interactively: npx @modelcontextprotocol/inspector npx reddit-mcp-server")
      console.error("[Setup]   Or run as HTTP:       TRANSPORT_TYPE=httpStream npx reddit-mcp-server")
    }
    await server.start({
      transportType: "stdio",
    })
  }
}

// Handle graceful shutdown
process.on("SIGINT", () => {
  console.error("[Shutdown] Shutting down Reddit MCP Server...")
  process.exit(0)
})

process.on("SIGTERM", () => {
  console.error("[Shutdown] Shutting down Reddit MCP Server...")
  process.exit(0)
})

void main().catch(console.error)
