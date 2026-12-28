/* eslint-disable functype/prefer-either --
 * This module is the imperative-to-functional boundary for the Reddit HTTP client.
 * Each public method runs its failure-producing region inside a `Try` and converts the
 * result to `Either<RedditError, T>` via the total `classifyRedditError`. Because the body
 * of `Try.async(() => Promise<T>)` can only signal failure by throwing, the `throw`s here
 * (HTTP/validation/domain errors, and the validateWriteAccess/claimContent helpers
 * they call) are local control-flow captured by that `Try` — they never escape the method
 * boundary. prefer-either's "return Either.left" suggestion does not apply inside a Try body.
 */
import crypto from "crypto"
import type { Either } from "functype"
import { Left, Option, Right, Try } from "functype"

import type {
  BotDisclosureConfig,
  ContentRecord,
  Page,
  PostComments,
  RedditApiCommentResponse,
  RedditApiCommentTreeData,
  RedditApiEditResponse,
  RedditApiInfoResponse,
  RedditApiLinkFlairResponse,
  RedditApiListingResponse,
  RedditApiMeResponse,
  RedditApiMoreChildrenResponse,
  RedditApiPopularSubredditsResponse,
  RedditApiPostCommentsResponse,
  RedditApiPostData,
  RedditApiRulesResponse,
  RedditApiSubmitResponse,
  RedditApiSubredditResponse,
  RedditApiUserResponse,
  RedditAuthMode,
  RedditClientConfig,
  RedditComment,
  RedditFlair,
  RedditPost,
  RedditRule,
  RedditSubreddit,
  RedditUser,
  RetryConfig,
  SafeModeConfig,
  UserContent,
} from "../types"
import { parseSessionCookie } from "../utils/env"
import { normalizeFullname, normalizeSubreddit, normalizeThingId, normalizeUsername } from "../utils/reddit-identifiers"
import { ArcticShiftClient, THROTTLE_DELAYS } from "./arctic-shift-client"
import type { RedditError } from "./errors"
import {
  ApiError,
  classifyRedditError,
  HttpError,
  isRedditError,
  NotAuthenticatedError,
  NotFoundError,
  ValidationError,
} from "./errors"
import {
  collectMoreIds,
  parseCommentData,
  parseCommentTree,
  parsePostData,
  parseRuleData,
  parseSubredditData,
  parseSubredditSearchData,
  parseUserSearchData,
} from "./reddit-parsers"
import { ResponseCache } from "./response-cache"

// Extract Reddit's pagination cursors from a listing's `data`. Reddit returns `after`/`before`
// as a fullname string or null; we surface only present string cursors (no undefined keys, so
// this is safe under exactOptionalPropertyTypes).
function listingCursor(data: { readonly [key: string]: unknown }): Pick<Page<unknown>, "after" | "before"> {
  const after = typeof data.after === "string" ? { after: data.after } : {}
  const before = typeof data.before === "string" ? { before: data.before } : {}
  return { ...after, ...before }
}

// Web-session mode: a signed-in browser cookie is exchanged for OAuth bearers at accounts.reddit.com.
// These are Reddit's own public client IDs for its Android app and website; the request authenticates
// with the session cookie, not a client secret. Search only accepts the Android app's bearer.
const SESSION_TOKEN_URL = "https://accounts.reddit.com/api/access_token"
const SESSION_WEB_CLIENT_ID = "0R-WAMhuoo-MyQ"
const SESSION_ANDROID_CLIENT_ID = "ohXpoqrZYub1kg"
// Refresh a minute before the bearer's own expiry so a request cannot race it.
const SESSION_TOKEN_MARGIN_MS = 60_000
const SESSION_TOKEN_FALLBACK_TTL_MS = 24 * 60 * 60 * 1000

type SessionTokenKind = "web" | "android"

function jwtClaims(token: string): Option<{ readonly exp?: number; readonly sub?: string }> {
  const payload = token.split(".").at(1)
  if (payload === undefined) return Option.none()
  return Try(() => {
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/")
    const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=")
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as unknown
  })
    .toOption()
    .flatMap((parsed) =>
      typeof parsed === "object" && parsed !== null
        ? Option(parsed as { readonly exp?: number; readonly sub?: string })
        : Option.none(),
    )
}

// The archive returns newest-first only; say so when the caller asked for another order.
function withIgnoredSortNotice<T>(page: Page<T>, sort?: string): Page<T> {
  if (sort === undefined || sort === "new") return page
  return { ...page, notice: `Archive results are newest-first; sort="${sort}" was ignored.` }
}

export class RedditClient {
  private readonly clientId: string
  private readonly clientSecret: string
  private readonly userAgent: string
  private readonly username?: string
  private readonly password?: string
  private readonly baseUrl: string
  private readonly authMode: RedditAuthMode
  private readonly hasCredentials: boolean
  private readonly sessionCookie?: string
  private readonly sessionCookieError?: string
  // Web-session auth: requests carry a bearer minted from the cookie, not an API app token.
  readonly isSession: boolean
  private readonly safeMode: SafeModeConfig
  private readonly botDisclosure: BotDisclosureConfig
  private readonly cache?: ResponseCache
  private readonly retry: RetryConfig
  private readonly arctic: ArcticShiftClient
  // No OAuth credentials: reads go to the Arctic Shift archive.
  readonly keyless: boolean

  // Mutable state — inherent to a stateful HTTP client with token refresh

  private accessToken?: string

  private tokenExpiry: number = 0

  private authenticated: boolean = false

  private sessionToken?: string

  private sessionTokenExpiry: number = 0

  private androidToken?: string

  private androidTokenExpiry: number = 0

  private resolvedUsername?: string

  private lastWriteTime: number = 0

  private recentContentRecords: ReadonlyArray<ContentRecord> = []

  constructor(config: RedditClientConfig) {
    this.clientId = config.clientId
    this.clientSecret = config.clientSecret
    this.userAgent = config.userAgent
    this.username = config.username
    this.password = config.password
    this.authMode = config.authMode ?? "auto"
    this.hasCredentials = Boolean(this.clientId && this.clientSecret)
    // Strict opt-in: auto ignores the cookie, so only an explicit session mode uses the browser session.
    this.isSession = this.authMode === "session"
    const parsedCookie = this.isSession ? parseSessionCookie(config.sessionCookie ?? "") : undefined
    this.sessionCookie = parsedCookie?.fold(
      () => undefined,
      (value) => value,
    )
    this.sessionCookieError = parsedCookie?.fold(
      (error) => error,
      () => undefined,
    )
    this.baseUrl = this.determineBaseUrl()

    this.safeMode = config.safeMode ?? {
      enabled: false,
      mode: "off",
      writeDelayMs: 0,
      duplicateCheck: false,
      maxRecentHashes: 10,
    }

    this.botDisclosure = config.botDisclosure ?? { enabled: false, footer: "" }

    this.cache = config.cache?.enabled === true ? new ResponseCache({ maxBytes: config.cache.maxBytes }) : undefined

    this.retry = config.retry ?? { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 60000 }
    this.keyless = this.authMode === "anonymous" || (this.authMode === "auto" && !this.hasCredentials)
    this.arctic = new ArcticShiftClient(this.userAgent, this.cache, {
      ...THROTTLE_DELAYS,
      maxRetries: config.archiveMaxRetries ?? THROTTLE_DELAYS.maxRetries,
    })
  }

  private determineBaseUrl(): string {
    switch (this.authMode) {
      case "authenticated":
        return "https://oauth.reddit.com"
      case "anonymous":
        return "https://www.reddit.com"
      case "session":
        return "https://oauth.reddit.com"
      case "auto":
        return this.hasCredentials ? "https://oauth.reddit.com" : "https://www.reddit.com"
    }
  }

  // Low-level HTTP boundary. Returns Either<Error, Response>: a Right even for non-ok HTTP
  // statuses (callers inspect response.ok); only thrown failures (network, auth) become Left.
  private async makeRequest(path: string, options: RequestInit = {}): Promise<Either<Error, Response>> {
    const attempt = await Try.async(async (): Promise<Response> => {
      const url = `${this.baseUrl}${path}`
      const method = (options.method ?? "GET").toUpperCase()
      const cacheable = this.cache !== undefined && method === "GET"

      if (cacheable) {
        const cached = this.cache!.get(url)
        if (cached !== undefined) {
          return new Response(cached.body, { status: cached.status })
        }
      }

      const requiresAuth =
        this.authMode === "authenticated" || this.isSession || (this.authMode === "auto" && this.hasCredentials)

      if (requiresAuth) {
        if (this.isSession) {
          // Mints (or reuses) the bearer for this route; search needs the Android app's token.
          await this.ensureSessionToken(this.sessionTokenKind(path))
        } else if (Date.now() >= this.tokenExpiry || !this.authenticated) {
          const authResult = await this.authenticate()
          authResult.orThrow((e) => e)
        }
      }

      const headers: Record<string, string> = {
        "User-Agent": this.userAgent,

        ...(options.headers as Record<string, string> | undefined),
      }

      if (this.isSession) {
        headers["Authorization"] = `Bearer ${await this.ensureSessionToken(this.sessionTokenKind(path))}`
      } else if (requiresAuth && this.accessToken !== undefined) {
        headers["Authorization"] = `Bearer ${this.accessToken}`
      }

      // 401 once-off re-auth, then retry the request (which itself honors 429 backoff).
      const sendWithReauth = async (targetUrl: string, targetHeaders: Record<string, string>): Promise<Response> => {
        const initial = await this.fetchWithRetry(targetUrl, options, targetHeaders, path, 0)
        if (initial.status !== 401 || !(this.authenticated || this.isSession)) return initial
        const authorization = await this.reauthorize(path)
        return this.fetchWithRetry(targetUrl, options, { ...targetHeaders, Authorization: authorization }, path, 0)
      }

      const response = await sendWithReauth(url, headers)

      // Cache successful read responses and return a fresh, readable Response.
      // (A fetch Response body can only be consumed once, so we re-wrap the text.)
      if (cacheable && response.ok) {
        const text = await response.text()
        this.cache!.set(url, text, response.status)
        return new Response(text, { status: response.status })
      }

      return response
    })

    return attempt.toEither((error) => error)
  }

  async authenticate(): Promise<Either<Error, void>> {
    if (this.authMode === "anonymous") {
      this.authenticated = false
      return Right(undefined as void)
    }

    if (this.isSession) {
      const attempt = await Try.async(async (): Promise<void> => {
        await this.ensureSessionToken("web")
        this.authenticated = true
      })
      return attempt.toEither((error) => error)
    }

    if (this.authMode === "authenticated" && !this.hasCredentials) {
      return Left(new Error("Authenticated mode requires REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET"))
    }

    if (this.authMode === "auto" && !this.hasCredentials) {
      this.authenticated = false
      return Right(undefined as void)
    }

    const attempt = await Try.async(async (): Promise<void> => {
      const now = Date.now()
      if (this.accessToken !== undefined && now < this.tokenExpiry) {
        return
      }

      const authUrl = "https://www.reddit.com/api/v1/access_token"
      const authData = new URLSearchParams()

      const { username } = this
      const { password } = this
      const isUserAuth = Boolean(username && password)
      if (isUserAuth && username !== undefined && password !== undefined) {
        authData.append("grant_type", "password")
        authData.append("username", username)
        authData.append("password", password)
      } else {
        authData.append("grant_type", "client_credentials")
      }

      const credentials = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString("base64")
      const response = await fetch(authUrl, {
        method: "POST",
        headers: {
          "User-Agent": this.userAgent,
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${credentials}`,
        },
        body: authData.toString(),
      })

      if (!response.ok) {
        const statusText = response.statusText !== "" ? response.statusText : "Unknown Error"
        throw new Error(`Authentication failed: ${response.status} ${statusText}`)
      }

      const data = (await response.json()) as { access_token: string; expires_in: number }
      this.accessToken = data.access_token
      this.tokenExpiry = now + data.expires_in * 1000
      this.authenticated = true
    })

    return attempt.toEither((error) => error)
  }

  async checkAuthentication(): Promise<boolean> {
    if (!this.authenticated) {
      const result = await this.authenticate()
      return result.isRight()
    }
    return true
  }

  private validateWriteAccess(): void {
    if (this.keyless) {
      throw new NotAuthenticatedError(
        "Write operations require OAuth credentials (REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET) " +
          "in addition to REDDIT_USERNAME and REDDIT_PASSWORD, or a web session " +
          "(REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE).",
      )
    }
    // A web session already identifies the account, so no username/password is needed.
    if (this.isSession) return
    if (this.username === undefined || this.password === undefined) {
      throw new NotAuthenticatedError("Write operations require REDDIT_USERNAME and REDDIT_PASSWORD")
    }
  }

  private async enforceWriteRateLimit(): Promise<void> {
    if (!this.safeMode.enabled || this.safeMode.writeDelayMs <= 0) {
      return
    }

    const now = Date.now()
    const elapsed = now - this.lastWriteTime
    if (elapsed < this.safeMode.writeDelayMs) {
      const waitTime = this.safeMode.writeDelayMs - elapsed
      console.error(`[SafeMode] Rate limit: waiting ${waitTime}ms before write operation`)
      await new Promise((resolve) => setTimeout(resolve, waitTime))
    }
    this.lastWriteTime = Date.now()
  }

  private hashContent(content: string): string {
    return crypto.createHash("sha256").update(content.trim().toLowerCase()).digest("hex")
  }

  // Rejects duplicate content, else records it and returns a function that removes that record.
  // Check and record are one synchronous step, so parallel identical writes can't both pass. Release only
  // when Reddit clearly refused the write: after a 5xx, network or parse failure it may have been accepted.
  private claimContent(content: string, subreddit?: string): () => void {
    if (!this.safeMode.enabled || !this.safeMode.duplicateCheck) {
      return () => undefined
    }

    const hash = this.hashContent(content)

    const duplicate = this.recentContentRecords.find((record) => record.hash === hash)
    if (duplicate !== undefined) {
      if (subreddit !== undefined && duplicate.subreddit !== "" && subreddit !== duplicate.subreddit) {
        throw new ValidationError(
          "Cross-subreddit duplicate detected. Reddit's Responsible Builder Policy prohibits " +
            "posting identical or substantially similar content across multiple subreddits. " +
            "Please create unique content for each subreddit.",
        )
      }
      throw new ValidationError(
        "Duplicate content detected. Reddit's spam filter may ban your account for posting identical content. " +
          "Please modify your content and try again.",
      )
    }

    const claimed: ContentRecord = { hash, subreddit: subreddit ?? "", timestamp: Date.now() }
    this.recentContentRecords = [...this.recentContentRecords, claimed].slice(-this.safeMode.maxRecentHashes)
    return () => {
      this.recentContentRecords = this.recentContentRecords.filter((record) => record !== claimed)
    }
  }

  // Re-authenticate and return a fresh Bearer header value (throws via orThrow on failure).
  private async reauthorize(path: string): Promise<string> {
    if (this.isSession) {
      const kind = this.sessionTokenKind(path)
      this.sessionToken = undefined
      this.sessionTokenExpiry = 0
      if (kind === "android") {
        this.androidToken = undefined
        this.androidTokenExpiry = 0
      }
      return `Bearer ${await this.ensureSessionToken(kind)}`
    }
    const result = await this.authenticate()
    result.orThrow((e) => e)
    return `Bearer ${this.accessToken}`
  }

  // Search is the one route oauth.reddit.com refuses the web client's bearer for; the Android app's works.
  private sessionTokenKind(path: string): SessionTokenKind {
    return path.includes("/search") ? "android" : "web"
  }

  private async ensureSessionToken(kind: SessionTokenKind): Promise<string> {
    const now = Date.now()
    const cached = kind === "android" ? this.androidToken : this.sessionToken
    const expiry = kind === "android" ? this.androidTokenExpiry : this.sessionTokenExpiry
    if (cached !== undefined && now < expiry) return cached

    if (this.sessionCookieError !== undefined) {
      throw new Error(this.sessionCookieError)
    }
    if (this.sessionCookie === undefined || this.sessionCookie.trim() === "") {
      throw new Error("Web session mode requires REDDIT_AUTH_MODE=session and REDDIT_SESSION_COOKIE")
    }

    const clientId = kind === "android" ? SESSION_ANDROID_CLIENT_ID : SESSION_WEB_CLIENT_ID
    // The cookie is validated above, but never let a raw fetch error (which could echo the header)
    // reach a tool result or a log.
    const minted = await Try.async(() =>
      fetch(SESSION_TOKEN_URL, {
        method: "POST",
        headers: {
          "User-Agent": this.userAgent,
          "Content-Type": "application/json",
          Accept: "application/json",
          Cookie: this.sessionCookie ?? "",
          Authorization: `Basic ${Buffer.from(`${clientId}:`).toString("base64")}`,
        },
        body: JSON.stringify({ scopes: ["*"] }),
      }),
    )
    const response = minted.fold(
      () => {
        throw new Error("Session authentication failed: could not reach accounts.reddit.com")
      },
      (value) => value,
    )

    if (!response.ok) {
      const statusText = response.statusText !== "" ? response.statusText : "Unknown Error"
      throw new Error(`Session authentication failed: ${response.status} ${statusText}`)
    }

    const data = (await response.json()) as { access_token?: string }
    const token = data.access_token
    if (token === undefined || token === "") {
      throw new Error("Session authentication failed: no access token returned")
    }

    // A signed-out cookie still gets HTTP 200, with an anonymous "loid..." token; it cannot act as the account.
    const claims = jwtClaims(token).orUndefined()
    if (claims?.sub?.startsWith("loid") === true) {
      throw new Error("Session authentication failed: the session cookie is signed out")
    }

    const expiresAt =
      typeof claims?.exp === "number"
        ? claims.exp * 1000 - SESSION_TOKEN_MARGIN_MS
        : now + SESSION_TOKEN_FALLBACK_TTL_MS - SESSION_TOKEN_MARGIN_MS
    if (kind === "android") {
      this.androidToken = token
      this.androidTokenExpiry = expiresAt
    } else {
      this.sessionToken = token
      this.sessionTokenExpiry = expiresAt
    }
    return token
  }

  // Fetch with transparent retry on HTTP 429. Honors Retry-After / x-ratelimit-reset, else
  // exponential backoff; surfaces the 429 once retries are exhausted or the required wait
  // exceeds the cap. Recursive (not a loop) to satisfy the functional style.
  private async fetchWithRetry(
    url: string,
    options: RequestInit,
    headers: Record<string, string>,
    path: string,
    attempt: number,
  ): Promise<Response> {
    const response = await fetch(url, { ...options, headers })
    if (response.status !== 429 || attempt >= this.retry.maxRetries) {
      return response
    }

    const wait = this.retryAfterMs(response).fold(
      () => Math.min(this.retry.baseDelayMs * 2 ** attempt, this.retry.maxDelayMs),
      (ms) => ms,
    )
    if (wait > this.retry.maxDelayMs) {
      return response
    }

    console.error(`[RateLimit] 429 from ${path} — retry ${attempt + 1}/${this.retry.maxRetries} in ${wait}ms`)
    await new Promise((resolve) => setTimeout(resolve, wait))
    return this.fetchWithRetry(url, options, headers, path, attempt + 1)
  }

  // Parse a retry delay (ms) from a 429 response: prefer Retry-After (delta-seconds or
  // HTTP-date), then x-ratelimit-reset (seconds). None when no usable header is present,
  // signalling the caller to fall back to exponential backoff.
  private retryAfterMs(response: Response): Option<number> {
    const { headers } = response

    const retryAfter = headers.get("retry-after")
    if (retryAfter !== null && retryAfter !== "") {
      const seconds = Number(retryAfter)
      if (!Number.isNaN(seconds)) {
        return Option(seconds * 1000)
      }
      const when = Date.parse(retryAfter)
      if (!Number.isNaN(when)) {
        return Option(Math.max(0, when - Date.now()))
      }
    }

    const reset = headers.get("x-ratelimit-reset")
    if (reset !== null && reset !== "") {
      const seconds = Number(reset)
      if (!Number.isNaN(seconds)) {
        return Option(seconds * 1000)
      }
    }

    return Option.none()
  }

  private appendBotDisclosure(content: string): string {
    if (!this.botDisclosure.enabled || this.botDisclosure.footer === "") {
      return content
    }
    return `${content}${this.botDisclosure.footer}`
  }

  private requiresOAuthError(tool: string): Either<RedditError, never> {
    return Left(
      new NotAuthenticatedError(
        `${tool} requires OAuth credentials (REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET) or a web session ` +
          "(REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE). Keyless mode (the Arctic Shift archive) cannot provide it.",
      ),
    )
  }

  // Keyless listings come from the Arctic Shift archive, which only knows newest-first.
  private async keylessListing(
    subreddit: string,
    sort: string,
    limit: number,
    after?: string,
  ): Promise<Either<RedditError, Page<RedditPost>>> {
    const listed = await this.arctic.listSubredditPosts(subreddit, limit, after)
    if (sort === "new") return listed
    return listed.map((page) => ({
      ...page,
      notice: `These are the newest posts from the Arctic Shift archive, not "${sort}" ranking.`,
    }))
  }

  private async keylessSearch(
    query: string,
    type: string,
    options: {
      readonly subreddit?: string
      readonly limit?: number
      readonly after?: string
      readonly timeFilter?: string
    },
  ): Promise<Either<RedditError, Page<RedditPost>>> {
    if (type === "sr") return this.arctic.searchSubreddits(query, options.limit)
    if (type === "user") {
      return Left(
        new NotAuthenticatedError(
          "search_reddit type=user requires OAuth credentials. Use get_user_info with an exact username instead.",
        ),
      )
    }
    return this.arctic.searchPosts(query, options)
  }

  async getUser(username: string): Promise<Either<RedditError, RedditUser>> {
    if (this.keyless) return this.arctic.getUser(username)
    const context = `Failed to get user info for ${username}`
    const attempt = await Try.async(async (): Promise<RedditUser> => {
      const response = (await this.makeRequest(`/user/${normalizeUsername(username)}/about.json`)).orThrow((e) => e)
      if (!response.ok) {
        throw new HttpError(response.status, `${context}: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiUserResponse
      const { data } = json

      return {
        name: data.name,
        id: data.id,
        commentKarma: data.comment_karma,
        linkKarma: data.link_karma,
        totalKarma: data.total_karma ?? data.comment_karma + data.link_karma,
        isMod: data.is_mod,
        isGold: data.is_gold,
        isEmployee: data.is_employee,
        createdUtc: data.created_utc,
        profileUrl: `https://reddit.com/user/${data.name}`,
      }
    })

    return attempt.toEither((error) => classifyRedditError(error, context))
  }

  // Fetch + split a mixed user listing (saved/overview) into posts (t3) and comments (t1).
  private async getUserContent(path: string, context: string): Promise<Either<RedditError, UserContent>> {
    const attempt = await Try.async(async (): Promise<UserContent> => {
      const response = (await this.makeRequest(path)).orThrow((e) => e)
      if (!response.ok) {
        throw new HttpError(response.status, `${context}: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiListingResponse<RedditApiPostData | RedditApiCommentTreeData>
      const posts = json.data.children
        .filter((child) => child.kind === "t3")
        .map((child) => parsePostData(child.data as RedditApiPostData))
      const comments = json.data.children
        .filter((child) => child.kind === "t1")
        .map((child) => parseCommentData(child.data as RedditApiCommentTreeData))
      return { posts, comments, ...listingCursor(json.data) }
    })

    return attempt.toEither((error) => classifyRedditError(error, context))
  }

  async getMyOverview(
    options: { readonly limit?: number; readonly after?: string } = {},
  ): Promise<Either<RedditError, UserContent>> {
    if (this.keyless) return this.requiresOAuthError("get_my_overview")
    const { limit = 25, after } = options
    const params = new URLSearchParams({ limit: limit.toString() })
    if (after !== undefined) {
      params.set("after", after)
    }
    return (await this.resolveUsername()).flatMapAsync((username) =>
      this.getUserContent(
        `/user/${encodeURIComponent(username)}/overview.json?${params}`,
        "Failed to get your overview",
      ),
    )
  }

  async getMySaved(
    options: { readonly limit?: number; readonly after?: string } = {},
  ): Promise<Either<RedditError, UserContent>> {
    if (this.keyless) return this.requiresOAuthError("get_my_saved")
    const { limit = 25, after } = options
    const params = new URLSearchParams({ limit: limit.toString() })
    if (after !== undefined) {
      params.set("after", after)
    }
    return (await this.resolveUsername()).flatMapAsync((username) =>
      this.getUserContent(`/user/${encodeURIComponent(username)}/saved.json?${params}`, "Failed to get saved content"),
    )
  }

  // The signed-in account's username: /api/v1/me for a web session (the cookie's account, never
  // REDDIT_USERNAME), or the configured one for username/password credentials. Account-lookup
  // failures are returned as the real error, never hidden as a missing configuration.
  private async resolveUsername(): Promise<Either<RedditError, string>> {
    if (!this.isSession) {
      return this.username !== undefined
        ? Right(this.username)
        : Left(
            new NotAuthenticatedError(
              "This operation requires REDDIT_USERNAME or a web session " +
                "(REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE)",
            ),
          )
    }
    if (this.resolvedUsername !== undefined) return Right(this.resolvedUsername)
    const context = "Failed to resolve the session account"
    const attempt = await Try.async(async (): Promise<string> => {
      const response = (await this.makeRequest("/api/v1/me")).orThrow((e) => e)
      if (!response.ok) {
        throw new HttpError(response.status, `${context}: HTTP ${response.status}`)
      }
      const data = (await response.json()) as RedditApiMeResponse
      if (typeof data.name !== "string" || data.name === "") {
        throw new ApiError(`${context}: Reddit returned no username`)
      }
      this.resolvedUsername = data.name
      return data.name
    })
    return attempt.toEither((error) => classifyRedditError(error, context))
  }

  // The authenticated user's own account (requires user credentials or a web session).
  async getMe(): Promise<Either<RedditError, RedditUser>> {
    if (this.keyless) return this.requiresOAuthError("get_me")
    if (this.username === undefined && !this.isSession) {
      return Left(
        new NotAuthenticatedError(
          "Fetching your account requires REDDIT_USERNAME or a web session " +
            "(REDDIT_AUTH_MODE=session with REDDIT_SESSION_COOKIE)",
        ),
      )
    }
    const context = "Failed to get authenticated user info"
    const attempt = await Try.async(async (): Promise<RedditUser> => {
      const response = (await this.makeRequest("/api/v1/me")).orThrow((e) => e)
      if (!response.ok) {
        throw new HttpError(response.status, `${context}: HTTP ${response.status}`)
      }

      const data = (await response.json()) as RedditApiMeResponse
      return {
        name: data.name,
        id: data.id,
        commentKarma: data.comment_karma,
        linkKarma: data.link_karma,
        totalKarma: data.total_karma ?? data.comment_karma + data.link_karma,
        isMod: data.is_mod,
        isGold: data.is_gold,
        isEmployee: data.is_employee,
        createdUtc: data.created_utc,
        profileUrl: `https://reddit.com/user/${data.name}`,
      }
    })

    return attempt.toEither((error) => classifyRedditError(error, context))
  }

  async getSubredditInfo(subredditName: string): Promise<Either<RedditError, RedditSubreddit>> {
    if (this.keyless) return this.arctic.getSubredditInfo(subredditName)
    const context = `Failed to get subreddit info for ${subredditName}`
    const attempt = await Try.async(async (): Promise<RedditSubreddit> => {
      const response = (await this.makeRequest(`/r/${normalizeSubreddit(subredditName)}/about.json`)).orThrow((e) => e)
      if (!response.ok) {
        throw new HttpError(response.status, `${context}: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiSubredditResponse
      return parseSubredditData(json.data)
    })

    return attempt.toEither((error) => classifyRedditError(error, context))
  }

  async getSubredditRules(subreddit: string): Promise<Either<RedditError, readonly RedditRule[]>> {
    if (this.keyless) return this.arctic.getSubredditRules(subreddit)
    const context = `Failed to get rules for r/${subreddit}`
    const attempt = await Try.async(async (): Promise<readonly RedditRule[]> => {
      const response = (await this.makeRequest(`/r/${normalizeSubreddit(subreddit)}/about/rules.json`)).orThrow(
        (e) => e,
      )
      if (!response.ok) {
        throw new HttpError(response.status, `${context}: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiRulesResponse
      return json.rules.map(parseRuleData)
    })

    return attempt.toEither((error) => classifyRedditError(error, context))
  }

  async getPostFlairs(subreddit: string): Promise<Either<RedditError, readonly RedditFlair[]>> {
    if (this.keyless) return this.requiresOAuthError("get_post_flairs")
    const context = `Failed to get post flairs for r/${subreddit}`
    const attempt = await Try.async(async (): Promise<readonly RedditFlair[]> => {
      const response = (await this.makeRequest(`/r/${normalizeSubreddit(subreddit)}/api/link_flair_v2.json`)).orThrow(
        (e) => e,
      )
      if (!response.ok) {
        throw new HttpError(response.status, `${context}: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiLinkFlairResponse
      return json.map((flair) => ({
        id: flair.id,
        text: flair.text,
        type: flair.type,
        textEditable: flair.text_editable,
      }))
    })

    return attempt.toEither((error) => classifyRedditError(error, context))
  }

  async getTopPosts(
    subreddit: string,
    timeFilter: string = "week",
    limit: number = 10,
    after?: string,
  ): Promise<Either<RedditError, Page<RedditPost>>> {
    if (this.keyless) {
      return this.keylessListing(subreddit, "top", limit, after)
    }

    const params = new URLSearchParams({
      t: timeFilter,
      limit: limit.toString(),
    })
    if (after !== undefined) {
      params.set("after", after)
    }
    const context = `Failed to get top posts for ${subreddit !== "" ? subreddit : "home"}`

    const attempt = await Try.async(async (): Promise<Page<RedditPost>> => {
      const name = normalizeSubreddit(subreddit)
      const endpoint = name !== "" ? `/r/${name}/top.json` : "/top.json"
      const response = (await this.makeRequest(`${endpoint}?${params}`)).orThrow((e) => e)
      if (!response.ok) {
        throw new HttpError(response.status, `Failed to get top posts: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiListingResponse<RedditApiPostData>
      const items = json.data.children.map((child) => parsePostData(child.data))
      return { items, ...listingCursor(json.data) }
    })

    return attempt.toEither((error) => classifyRedditError(error, context))
  }

  async browseSubreddit(
    subreddit: string,
    sort: string = "hot",
    timeFilter: string = "week",
    limit: number = 10,
    after?: string,
  ): Promise<Either<RedditError, Page<RedditPost>>> {
    const validSorts = ["hot", "new", "top", "rising", "controversial"]
    if (!validSorts.includes(sort)) {
      return Left(new ValidationError(`Invalid sort "${sort}". Valid options are: ${validSorts.join(", ")}`))
    }

    if (this.keyless) {
      return this.keylessListing(subreddit, sort, limit, after)
    }

    const params = new URLSearchParams({ limit: limit.toString() })
    // The time filter only applies to top/controversial listings.
    if (sort === "top" || sort === "controversial") {
      params.set("t", timeFilter)
    }
    if (after !== undefined) {
      params.set("after", after)
    }
    const home = subreddit !== "" ? subreddit : "home"
    const context = `Failed to browse r/${home} (${sort})`

    const attempt = await Try.async(async (): Promise<Page<RedditPost>> => {
      const name = normalizeSubreddit(subreddit)
      const endpoint = name !== "" ? `/r/${name}/${sort}.json` : `/${sort}.json`
      const response = (await this.makeRequest(`${endpoint}?${params}`)).orThrow((e) => e)
      if (!response.ok) {
        throw new HttpError(response.status, `Failed to browse r/${home}: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiListingResponse<RedditApiPostData>
      const items = json.data.children.map((child) => parsePostData(child.data))
      return { items, ...listingCursor(json.data) }
    })

    return attempt.toEither((error) => classifyRedditError(error, context))
  }

  async getPost(postId: string, subreddit?: string): Promise<Either<RedditError, RedditPost>> {
    if (this.keyless) return this.arctic.getPost(postId)
    const context = `Failed to get post with ID ${postId}`

    const attempt = await Try.async(async (): Promise<RedditPost> => {
      const id = normalizeThingId(postId)
      const endpoint = Option(subreddit).fold(
        () => `/api/info.json?id=t3_${id}`,
        (sr) => `/r/${normalizeSubreddit(sr)}/comments/${id}.json`,
      )
      const response = (await this.makeRequest(endpoint)).orThrow((e) => e)
      if (!response.ok) {
        throw new HttpError(response.status, `${context}: HTTP ${response.status}`)
      }

      if (subreddit !== undefined) {
        const json = (await response.json()) as [RedditApiListingResponse<RedditApiPostData>, unknown]
        return parsePostData(json[0].data.children[0].data)
      }

      const json = (await response.json()) as RedditApiInfoResponse
      if (json.data.children.length === 0) {
        throw new NotFoundError(`Post with ID ${postId} not found`)
      }
      return parsePostData(json.data.children[0].data)
    })

    return attempt.toEither((error) => classifyRedditError(error, context))
  }

  async getTrendingSubreddits(limit: number = 5): Promise<Either<RedditError, readonly string[]>> {
    if (this.keyless) return this.requiresOAuthError("get_trending_subreddits")
    const params = new URLSearchParams({ limit: limit.toString() })
    const context = `Failed to get trending subreddits`

    const attempt = await Try.async(async (): Promise<readonly string[]> => {
      const response = (await this.makeRequest(`/subreddits/popular.json?${params}`)).orThrow((e) => e)
      if (!response.ok) {
        throw new HttpError(response.status, `${context}: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiPopularSubredditsResponse
      return json.data.children.map((child) => child.data.display_name)
    })

    return attempt.toEither((error) => classifyRedditError(error, context))
  }

  async createPost(
    subreddit: string,
    title: string,
    content: string,
    isSelf: boolean = true,
    flairId?: string,
    flairText?: string,
  ): Promise<Either<RedditError, RedditPost>> {
    const attempt = await Try.async(async (): Promise<RedditPost> => {
      this.validateWriteAccess()
      await this.enforceWriteRateLimit()

      const targetSubreddit = normalizeSubreddit(subreddit)
      if (targetSubreddit === "") {
        throw new ValidationError("A subreddit is required to create a post.")
      }
      const authResult = await this.authenticate()
      authResult.orThrow((e) => e)
      const release = this.claimContent(title + content, subreddit)

      const finalContent = isSelf ? this.appendBotDisclosure(content) : content
      const kind = isSelf ? "self" : "link"
      const params = new URLSearchParams()
      params.append("sr", targetSubreddit)
      params.append("kind", kind)
      params.append("title", title)
      params.append(isSelf ? "text" : "url", finalContent)
      params.append("api_type", "json")
      if (flairId !== undefined) {
        params.append("flair_id", flairId)
      }
      if (flairText !== undefined) {
        params.append("flair_text", flairText)
      }

      const response = (
        await this.makeRequest("/api/submit", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: params.toString(),
        })
      ).orThrow((e) => e)

      if (!response.ok) {
        if (response.status < 500) release()
        throw new HttpError(response.status, `Failed to create post: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiSubmitResponse

      if (json.json.errors !== undefined && json.json.errors.length > 0) {
        release()
        const errors = json.json.errors.map((e) => e[1]).join(", ")
        throw new ApiError(`Reddit API errors: ${errors}`)
      }

      const postId = json.json.data?.id ?? json.json.data?.name?.replace("t3_", "")

      if (postId === undefined) {
        throw new ApiError("No post ID returned from Reddit")
      }

      return (await this.getPost(postId, targetSubreddit)).orThrow((e) => e)
    })

    return attempt.toEither((error) => classifyRedditError(error))
  }

  async checkPostExists(postId: string): Promise<boolean> {
    const attempt = await Try.async(async (): Promise<boolean> => {
      const response = (await this.makeRequest(`/api/info.json?id=t3_${normalizeThingId(postId)}`)).orThrow((e) => e)
      if (!response.ok) {
        return false
      }

      const json = (await response.json()) as RedditApiInfoResponse
      return json.data.children.length > 0
    })

    return attempt.getOrElse(() => false)
  }

  async replyToPost(postId: string, content: string): Promise<Either<RedditError, RedditComment>> {
    const attempt = await Try.async(async (): Promise<RedditComment> => {
      this.validateWriteAccess()
      await this.enforceWriteRateLimit()

      const finalContent = this.appendBotDisclosure(content)
      const fullThingId = normalizeFullname(postId, "t3")

      if (!fullThingId.startsWith("t1_")) {
        const exists = await this.checkPostExists(normalizeThingId(postId))
        if (!exists) {
          throw new NotFoundError(`Post with ID ${postId} does not exist or is not accessible`)
        }
      }
      const authResult = await this.authenticate()
      authResult.orThrow((e) => e)
      const release = this.claimContent(content)

      const params = new URLSearchParams()
      params.append("thing_id", fullThingId)
      params.append("text", finalContent)
      params.append("api_type", "json")

      const response = (
        await this.makeRequest("/api/comment", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: params.toString(),
        })
      ).orThrow((e) => e)

      if (!response.ok) {
        if (response.status < 500) release()
        throw new HttpError(response.status, `Failed to reply: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiCommentResponse

      if (json.json.data?.things !== undefined && json.json.data.things.length > 0) {
        const commentData = json.json.data.things[0].data
        // The comment is already live; a failed account lookup must not turn that into an error.
        const author = (await this.resolveUsername()).fold(
          () => "[unknown]",
          (name) => name,
        )
        return {
          id: commentData.id,
          author,
          body: content,
          score: 1,
          controversiality: 0,
          subreddit: commentData.subreddit,
          submissionTitle: commentData.link_title ?? "",
          createdUtc: Date.now() / 1000,
          edited: false,
          isSubmitter: false,
          permalink: commentData.permalink,
        }
      } else if (json.json.errors !== undefined && json.json.errors.length > 0) {
        release()
        const errors = json.json.errors.map((e) => e[1]).join(", ")
        throw new ApiError(`Reddit API errors: ${errors}`)
      } else {
        throw new ApiError("Failed to parse reply response")
      }
    })

    return attempt.toEither((error) => classifyRedditError(error))
  }

  private async deleteThing(thingId: string, defaultKind: "t1" | "t3"): Promise<Either<RedditError, boolean>> {
    const attempt = await Try.async(async (): Promise<boolean> => {
      this.validateWriteAccess()

      const fullThingId = normalizeFullname(thingId, defaultKind)

      const params = new URLSearchParams()
      params.append("id", fullThingId)

      const response = (
        await this.makeRequest("/api/del", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: params.toString(),
        })
      ).orThrow((e) => e)

      if (!response.ok) {
        const errorText = await response.text()
        console.error(`[Reddit API] Delete failed: ${response.status} ${response.statusText}`)
        console.error(`[Reddit API] Error response: ${errorText}`)
        throw new HttpError(response.status, `HTTP ${response.status}: ${errorText}`)
      }

      console.error(`[Reddit API] Successfully deleted ${fullThingId}`)
      return true
    })

    return attempt.toEither((error) => {
      if (!isRedditError(error)) {
        console.error(`[Reddit API] Delete exception:`, error)
      }
      return classifyRedditError(error)
    })
  }

  async deletePost(thingId: string): Promise<Either<RedditError, boolean>> {
    return this.deleteThing(thingId, "t3")
  }

  async deleteComment(thingId: string): Promise<Either<RedditError, boolean>> {
    return this.deleteThing(thingId, "t1")
  }

  private async editThing(
    thingId: string,
    newText: string,
    defaultKind: "t1" | "t3",
  ): Promise<Either<RedditError, boolean>> {
    const attempt = await Try.async(async (): Promise<boolean> => {
      this.validateWriteAccess()
      await this.enforceWriteRateLimit()

      const finalText = this.appendBotDisclosure(newText)
      const fullThingId = normalizeFullname(thingId, defaultKind)
      const authResult = await this.authenticate()
      authResult.orThrow((e) => e)
      const release = this.claimContent(newText)

      const params = new URLSearchParams()
      params.append("thing_id", fullThingId)
      params.append("text", finalText)
      params.append("api_type", "json")

      const response = (
        await this.makeRequest("/api/editusertext", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: params.toString(),
        })
      ).orThrow((e) => e)

      if (!response.ok) {
        if (response.status < 500) release()
        throw new HttpError(response.status, `Failed to edit: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiEditResponse

      if (json.json.errors !== undefined && json.json.errors.length > 0) {
        release()
        const errors = json.json.errors.map((e) => e[1]).join(", ")
        throw new ApiError(`Reddit API errors: ${errors}`)
      }

      return true
    })

    return attempt.toEither((error) => classifyRedditError(error))
  }

  async editPost(thingId: string, newText: string): Promise<Either<RedditError, boolean>> {
    return this.editThing(thingId, newText, "t3")
  }

  async editComment(thingId: string, newText: string): Promise<Either<RedditError, boolean>> {
    return this.editThing(thingId, newText, "t1")
  }

  // Toggle a post's or comment's saved state via /api/save or /api/unsave. Both endpoints take
  // the same fullname id regardless of thing kind, so save/unsave share one helper (unlike
  // delete/edit, which need separate t1/t3 defaults per tool).
  private async setSaved(thingId: string, saved: boolean, category?: string): Promise<Either<RedditError, boolean>> {
    const attempt = await Try.async(async (): Promise<boolean> => {
      this.validateWriteAccess()

      const fullThingId = normalizeFullname(thingId, "t3")

      const params = new URLSearchParams()
      params.append("id", fullThingId)
      if (saved && category !== undefined) {
        params.append("category", category)
      }

      const response = (
        await this.makeRequest(saved ? "/api/save" : "/api/unsave", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: params.toString(),
        })
      ).orThrow((e) => e)

      if (!response.ok) {
        throw new HttpError(response.status, `Failed to ${saved ? "save" : "unsave"}: HTTP ${response.status}`)
      }

      return true
    })

    return attempt.toEither((error) => classifyRedditError(error))
  }

  async saveContent(thingId: string, category?: string): Promise<Either<RedditError, boolean>> {
    return this.setSaved(thingId, true, category)
  }

  async unsaveContent(thingId: string): Promise<Either<RedditError, boolean>> {
    return this.setSaved(thingId, false)
  }

  async searchReddit(
    query: string,
    options: {
      readonly subreddit?: string
      readonly sort?: string
      readonly timeFilter?: string
      readonly limit?: number
      readonly type?: string
      readonly after?: string
      readonly before?: string
    } = {},
  ): Promise<Either<RedditError, Page<RedditPost>>> {
    const { subreddit, sort = "relevance", timeFilter = "all", limit = 25, type = "link", after, before } = options
    if (this.keyless) {
      const page = await this.keylessSearch(query, type, { subreddit, limit, after, timeFilter })
      // "relevance" is the tool's default, so it isn't flagged; the tool header names the archive order instead.
      return type === "sr" || sort === "relevance" ? page : page.map((p) => withIgnoredSortNotice(p, sort))
    }
    const params = new URLSearchParams({
      q: query,
      sort,
      t: timeFilter,
      limit: limit.toString(),
      type,
      ...(subreddit !== undefined ? { restrict_sr: "true" } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(before !== undefined ? { before } : {}),
    })
    const context = `Failed to search Reddit for: ${query}`

    const attempt = await Try.async(async (): Promise<Page<RedditPost>> => {
      const endpoint = Option(subreddit).fold(
        () => "/search.json",
        (sr) => `/r/${normalizeSubreddit(sr)}/search.json`,
      )
      const response = (await this.makeRequest(`${endpoint}?${params}`)).orThrow((e) => e)
      if (!response.ok) {
        throw new HttpError(response.status, `Failed to search Reddit: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiListingResponse<Record<string, unknown>>

      const items = json.data.children.flatMap((child): readonly RedditPost[] => {
        if (child.kind === "t3") return [parsePostData(child.data as RedditApiPostData)]
        if (child.kind === "t5") return [parseSubredditSearchData(child.data as RedditApiSubredditResponse["data"])]
        if (child.kind === "t2") return [parseUserSearchData(child.data as RedditApiUserResponse["data"])]
        return []
      })
      return { items, ...listingCursor(json.data) }
    })

    return attempt.toEither((error) => classifyRedditError(error, context))
  }

  async getPostComments(
    postId: string,
    subreddit: string,
    options: {
      readonly sort?: string
      readonly limit?: number
    } = {},
  ): Promise<Either<RedditError, PostComments>> {
    if (this.keyless) return this.arctic.getPostComments(postId, options.limit)
    const { sort = "best", limit = 100 } = options
    const params = new URLSearchParams({
      sort,
      limit: limit.toString(),
    })
    const context = `Failed to get comments for post ${postId}`

    const attempt = await Try.async(async (): Promise<PostComments> => {
      const response = (
        await this.makeRequest(
          `/r/${normalizeSubreddit(subreddit)}/comments/${normalizeThingId(postId)}.json?${params}`,
        )
      ).orThrow((e) => e)
      if (!response.ok) {
        throw new HttpError(response.status, `Failed to get comments: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiPostCommentsResponse

      const postData = json[0].data.children[0].data
      const post = parsePostData(postData)

      const comments = parseCommentTree(json[1].data.children, post.title)

      return { post, comments, moreIds: collectMoreIds(json[1].data.children) }
    })

    return attempt.toEither((error) => classifyRedditError(error, context))
  }

  // Expand "load more" comment stubs via /api/morechildren. `commentIds` are the ids from a
  // `more` node returned by getPostComments. Returns a flat list of the expanded comments.
  async getMoreComments(
    linkId: string,
    commentIds: readonly string[],
  ): Promise<Either<RedditError, readonly RedditComment[]>> {
    if (this.keyless) return this.arctic.getComments(commentIds)
    const context = `Failed to expand comments for ${linkId}`

    const attempt = await Try.async(async (): Promise<readonly RedditComment[]> => {
      // Only Reddit has this cap: the archive used in keyless mode takes up to 500 ids.
      if (commentIds.length > 100) {
        throw new ValidationError(
          `Reddit expands at most 100 comment ids per call, got ${commentIds.length}. Split them into several calls.`,
        )
      }
      const params = new URLSearchParams({
        api_type: "json",
        link_id: normalizeFullname(linkId, "t3"),
        children: commentIds.map((id) => normalizeThingId(id)).join(","),
      })
      const response = (await this.makeRequest(`/api/morechildren?${params}`)).orThrow((e) => e)
      if (!response.ok) {
        throw new HttpError(response.status, `${context}: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiMoreChildrenResponse
      const things = json.json.data?.things ?? []
      return things
        .filter((thing) => thing.kind === "t1" && thing.data.body !== undefined)
        .map((thing) => parseCommentData(thing.data))
    })

    return attempt.toEither((error) => classifyRedditError(error, context))
  }

  async getUserPosts(
    username: string,
    options: {
      readonly sort?: string
      readonly timeFilter?: string
      readonly limit?: number
      readonly after?: string
    } = {},
  ): Promise<Either<RedditError, Page<RedditPost>>> {
    if (this.keyless) {
      const page = await this.arctic.getUserPosts(username, options.limit, options.after)
      return page.map((p) => withIgnoredSortNotice(p, options.sort))
    }
    const { sort = "new", timeFilter = "all", limit = 25, after } = options
    const params = new URLSearchParams({
      sort,
      t: timeFilter,
      limit: limit.toString(),
    })
    if (after !== undefined) {
      params.set("after", after)
    }
    const context = `Failed to get posts for user ${username}`

    const attempt = await Try.async(async (): Promise<Page<RedditPost>> => {
      const response = (
        await this.makeRequest(`/user/${normalizeUsername(username)}/submitted.json?${params}`)
      ).orThrow((e) => e)
      if (!response.ok) {
        throw new HttpError(response.status, `${context}: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiListingResponse<RedditApiPostData>

      const items = json.data.children.filter((child) => child.kind === "t3").map((child) => parsePostData(child.data))
      return { items, ...listingCursor(json.data) }
    })

    return attempt.toEither((error) => classifyRedditError(error, context))
  }

  async getUserComments(
    username: string,
    options: {
      readonly sort?: string
      readonly timeFilter?: string
      readonly limit?: number
      readonly after?: string
    } = {},
  ): Promise<Either<RedditError, Page<RedditComment>>> {
    if (this.keyless) {
      const page = await this.arctic.getUserComments(username, options.limit, options.after)
      return page.map((p) => withIgnoredSortNotice(p, options.sort))
    }
    const { sort = "new", timeFilter = "all", limit = 25, after } = options
    const params = new URLSearchParams({
      sort,
      t: timeFilter,
      limit: limit.toString(),
    })
    if (after !== undefined) {
      params.set("after", after)
    }
    const context = `Failed to get comments for user ${username}`

    const attempt = await Try.async(async (): Promise<Page<RedditComment>> => {
      const response = (await this.makeRequest(`/user/${normalizeUsername(username)}/comments.json?${params}`)).orThrow(
        (e) => e,
      )
      if (!response.ok) {
        throw new HttpError(response.status, `${context}: HTTP ${response.status}`)
      }

      const json = (await response.json()) as RedditApiListingResponse<RedditApiCommentTreeData>

      const items = json.data.children
        .filter((child) => child.kind === "t1")
        .map((child) => parseCommentData(child.data))
      return { items, ...listingCursor(json.data) }
    })

    return attempt.toEither((error) => classifyRedditError(error, context))
  }
}

// Create and export singleton instance
const clientHolder: { instance: Option<RedditClient> } = { instance: Option.none() }

export function initializeRedditClient(config: RedditClientConfig): RedditClient {
  const client = new RedditClient(config)

  clientHolder.instance = Option(client)
  return client
}

export function getRedditClient(): Option<RedditClient> {
  return clientHolder.instance
}
