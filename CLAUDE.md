# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a Reddit MCP (Model Context Protocol) server that provides tools for interacting with the Reddit API. It's built with TypeScript and uses [somamcp](https://github.com/sapientsai/somamcp) (SapientsAI's MCP framework on the MCP TypeScript SDK 2.x) to expose Reddit functionality as tools that can be used by AI assistants.

## Available Tools

### Read-only Tools

Tools marked **keyless** work without OAuth credentials via the Arctic Shift archive (see Authentication Flow and the Arctic Shift Client below).

- `get_top_posts` - Get top posts from a subreddit or home feed (**keyless**: the archive's newest posts for one subreddit, unranked)
- `browse_subreddit` - Browse a subreddit or home feed by sort order (hot, new, top, rising, controversial); `time_filter` applies only to top/controversial (**keyless**: the archive's newest posts for one subreddit, whatever the sort)
- `get_reddit_post` - Get a specific Reddit post with engagement analysis (**keyless**)
- `get_user_info` - Get detailed information about a Reddit user (**keyless**)
- `get_me` - Get the authenticated user's own account info (requires user credentials)
- `get_my_overview` - Get your own recent posts and comments (requires user credentials)
- `get_my_saved` - Get your saved posts and comments (requires user credentials; private)
- `get_subreddit_info` - Get subreddit details, stats, and community insights (**keyless**)
- `get_subreddit_rules` - Get a subreddit's posting rules (check before posting to avoid auto-removal) (**keyless**)
- `get_trending_subreddits` - Get currently trending/popular subreddits
- `search_reddit` - Search for posts, subreddits (`type=sr`), or users (`type=user`) across Reddit with filters (**keyless** within one subreddit; no `type=user`)
- `get_post_comments` - Get comments from a specific post with threading (**keyless**)
- `get_more_comments` - Expand truncated "load more" comment stubs via /api/morechildren (**keyless**)
- `get_user_posts` - Get posts submitted by a specific user (**keyless**)
- `get_user_comments` - Get comments made by a specific user (**keyless**)
- `get_post_flairs` - List a subreddit's available link flairs (requires OAuth credentials)

### Write Tools (User Credentials Required)

**IMPORTANT**: These tools require both REDDIT_USERNAME and REDDIT_PASSWORD to be configured, or session mode with `REDDIT_SESSION_WRITES=on`.

- `create_post` - Create a new post in a subreddit (text or link); accepts optional `flair_id`/`flair_text` (from `get_post_flairs`)
- `reply_to_post` - Post a reply to an existing Reddit post or comment
- `edit_post` - Edit your own Reddit post (self-text posts only, titles cannot be edited)
- `edit_comment` - Edit your own Reddit comment
- `save_content` - Save a post or comment to your account (works on any visible post/comment, not just your own)
- `unsave_content` - Remove a post or comment from your saved items
- `delete_post` - **PERMANENTLY** delete your own Reddit post (cannot be undone!)
- `delete_comment` - **PERMANENTLY** delete your own Reddit comment (cannot be undone!)

### Server Modes

The server supports two transport modes:

1. **HTTP Server**: set `TRANSPORT_TYPE=httpStream` (the Docker image does); runs on port 3000 with the `/mcp` endpoint
   - Used for Docker deployments and web-based clients
   - Access via: `http://localhost:3000/mcp`. Binds `127.0.0.1` unless `HOST` is set
   - Streamable HTTP only: somamcp has no legacy SSE endpoint, so `/sse` (served under FastMCP until 1.7.x) returns 404
   - Stateless: no `Mcp-Session-Id`; `GET`/`DELETE /mcp` answer 405. Bodies over 4 MiB get 413
   - CORS only for the origins in `HTTP_ALLOWED_ORIGINS` (none by default; never `cors: true`, which lets any website call the tools), and `streamKeepalive` (SSE keepalive frames, so idle-timeout proxies don't cut a tool call waiting out 429 retries)
   - `/health` returns JSON and needs no token; `/health/detail` takes the bearer token. `/info` and `/dashboard` are turned off; `/ready` no longer exists

2. **Stdio Mode (default)**: For CLI and npx usage
   - Used whenever `TRANSPORT_TYPE` is unset, including `npx reddit-mcp-server` and `node dist/index.js`
   - Used for integration with Claude Desktop and other MCP clients

## Development Commands

```bash
# Install dependencies
pnpm install

# Build TypeScript to JavaScript with tsdown (via ts-builds)
pnpm build

# Build, then open the MCP inspector for development/testing
pnpm inspect

# Rebuild on every change (tsdown --watch)
pnpm dev

# Format, lint, typecheck, test and build in one go (run before committing)
pnpm validate

# Build and start the server via npx
pnpm run ci    # validate's checks without fixing, as CI runs them (type `run`: `pnpm ci` is a clean install)
pnpm start

# Format code with oxfmt
pnpm format

# Check code formatting
pnpm format:check

# Lint code with Oxlint
pnpm lint

# Fix linting issues
pnpm lint:fix
```

## Architecture

### Core Components

1. **Reddit Client** (`src/client/reddit-client.ts`): Singleton pattern implementation that handles:
   - OAuth2 authentication (client credentials and password flow)
   - Token refresh before a request when the token has expired, and once more on a 401
   - Rate limiting and error handling
   - Keyless routing (Arctic Shift) when no OAuth credentials are available
   - Both read-only and authenticated operations

2. **Arctic Shift Client** (`src/client/arctic-shift-client.ts`): Keyless read backend over the [Arctic Shift](https://github.com/ArthurHeitmann/arctic_shift) archive, a free third-party Reddit archive:
   - Returns Reddit's own t3/t1/t5 JSON, so it shares parsers with `RedditClient` via `src/client/reddit-parsers.ts`
   - Sorts by creation date only: no hot/top ranking, no home feed, no multireddits (`a+b` is rejected)
   - Pagination cursor is the `created_utc` of the last item, passed back as `before`; it must be digits (validated before use)
   - Scores lag (often 0/1 on recent posts) and comment coverage can be incomplete; pages carry `source: "arctic"` and `index.ts` appends an archive disclaimer
   - Errors are `{data: null, error}`; empty `data` on a lookup is `NotFoundError`. 429 and "Timeout. Maybe slow down a bit" are throttling, retried `REDDIT_ARCHIVE_MAX_RETRIES` times (default 1, at most 2, `0` disables; `readArchiveMaxRetries` in `src/utils/env.ts` explains the limit) after the `X-RateLimit-Reset` seconds (capped at 10s; when the header is absent, 3s doubled on each later retry, capped at 10s). The header sits on every response and marks the next minute boundary, so only a final 429 reports it; a final timeout says to wait a few seconds
   - Shares `RedditClient`'s `ResponseCache`; sends the server's User-Agent

3. **Server and Tools** (`src/index.ts`): There is no `src/tools/` directory — every MCP tool is registered here with `server.addTool`:
   - The server is `createServer` from `somamcp/node` (port + stdio), with `enableIntrospection: false` so the tool list stays Reddit's 25 tools (`test_reddit_mcp_server` covers health)
   - Tools never throw: a failure returns `toolError(text)`, a `ContentResult` with `isError: true`. somamcp would turn a thrown error into an auto-classified JSON report whose keyword-matched suggestions mislead (a missing `subreddit` reads as "internal error"). `fold` needs `fold<string | ContentResult>(…)`, because it takes its type from the first branch
   - `createHttpAccess` (somamcp) decides who may call the server over HTTP; its `authenticate` is passed on every transport, because it lets stdio through
   - Shared render helpers: `formatPostSummary`, `formatUserContent`, `nextPageHint`, `sourceDisclaimer` (pages), `archiveDisclaimer` (single-item keyless tools)
   - Client setup (`setupRedditClient`) and transport startup (stdio or httpStream)
   - `src/bin.ts` is the npx/CLI entry point: it defaults to stdio when `TRANSPORT_TYPE` is blank, and handles `--help`/`--version`

4. **Formatters** (`src/utils/formatters.ts`): Turn client types into display shapes:
   - `formatPostInfo`: a link post shows its body text and then its URL; only the body is truncated
   - `formatCommentInfo(comment, maxLength = 5000)`: comment tools pass their own limit (200 for overview/saved, 300 for user comments and more-comments)
   - `truncateText`: shared cut-to-length helper; the result includes the `...`
   - Engagement and health analysis helpers

5. **Type Definitions** (`src/types.ts`): Comprehensive TypeScript types for all Reddit entities

### Authentication Flow

**Reddit now requires OAuth credentials for all API access** (mid-2026). Anonymous/unauthenticated requests are blocked with HTTP 403 across all networks. Self-service app creation at `/prefs/apps` was closed in November 2025, and from 2026-10-31 Reddit accepts no new requests for public API access.

**Reddit is closing its public API.** Its own posts of 2026-09-30 set the dates ([r/redditdev](https://www.reddit.com/r/redditdev/comments/1wubcvf/), [r/modnews](https://www.reddit.com/r/modnews/comments/1wubgvt/)): no new API access requests from 2026-10-31; RSS feeds end 2026-11-13 (feeds checked on 2026-12-15 answered 404 "Not Found", so the server no longer uses RSS); API access starts closing for unregistered apps on 2027-01-12; public API access closes for everyone in March 2027. When that happens, the OAuth path and every write tool stop working. Arctic Shift [collects its data through Reddit's API](https://github.com/ArthurHeitmann/arctic_shift/blob/master/file_content_explanations.md), so the keyless archive may stop getting new posts then too. README.md's "Reddit is closing its public API" section is the user-facing version; keep the two in step.

The server supports four authentication modes configured via `REDDIT_AUTH_MODE`:

1. **auto (default)**: Uses OAuth when credentials are provided, keyless mode otherwise
   - With REDDIT_CLIENT_ID + REDDIT_CLIENT_SECRET: full API access at 60-100 req/min
   - If the startup credential check fails (bad secret, Reddit down), the server logs a warning and starts anyway, so registries that start it with placeholder values (Glama) can still list its tools; each OAuth call retries authentication and returns the error
   - Without credentials: keyless mode (`RedditClient.keyless`). Every keyless read uses the Arctic Shift archive. Ranked sorts return the archive's newest posts with a `notice`, ignoring `time_filter`; the home feed, multireddits and Reddit `t3_` cursors are a `ValidationError` before any request
   - Still OAuth-only: `get_trending_subreddits`, `get_post_flairs`, `get_me`, `get_my_overview`, `get_my_saved`, `search_reddit type=user`, and all writes (`NotAuthenticatedError`)

2. **authenticated**: Explicitly requires OAuth credentials
   - Server fails to start if credentials are missing or Reddit rejects them at startup
   - 60-100 req/min
   - Use for production environments

3. **anonymous** (deprecated): Alias for keyless mode
   - Behaves identically to `auto` without credentials
   - Emits deprecation warning at startup

4. **session** (opt-in, at the user's own risk): Signs in with a browser cookie from `REDDIT_SESSION_COOKIE` or `REDDIT_SESSION_COOKIE_FILE`
   - `RedditClient.isSession`. `ensureSessionToken` exchanges the cookie for a ~24-hour bearer at `accounts.reddit.com`, using the client ID of Reddit's own website, and sends it to `oauth.reddit.com` with a browser User-Agent
   - Reddit may ban the account. Keep the "USE AT YOUR OWN RISK" warning in the README, `.env.example`, `--help` and the startup output (`SESSION_RISK_WARNING`)
   - The account comes from `/api/v1/me`, never `REDDIT_USERNAME`. Read-only unless `REDDIT_SESSION_WRITES=on`; `REDDIT_USERNAME`/`REDDIT_PASSWORD` never turn its writes on
   - No other mode reads the cookie. `parseSessionCookie` checks it at startup; no error may repeat its value
   - A contributor's run saw about 100 requests per 10 minutes, and 403 on nearly every search

**Write operations** (create_post, reply_to_post, edit_post, edit_comment, save_content, unsave_content, delete_post, delete_comment):

- Require REDDIT_USERNAME and REDDIT_PASSWORD in every mode except `session`, which needs `REDDIT_SESSION_WRITES=on` instead
- Will fail gracefully with a clear error message if credentials are missing
- Token management is handled automatically by the Reddit client

### Safe Mode (Spam Protection)

The server includes optional safeguards to protect against Reddit's spam detection, configured via `REDDIT_SAFE_MODE`:

1. **off**: No safeguards
2. **standard (default)**: Recommended for normal use
   - 2-second delay between write operations
   - Duplicate content detection (tracks last 10 items)
3. **strict**: For cautious automated posting
   - 5-second delay between write operations
   - Aggressive duplicate detection (tracks last 20 items)

**Features:**

- **Rate Limiting**: Enforces minimum delays between write operations to avoid spam flags
- **Duplicate Detection**: Blocks identical content from being posted, with clear error messages. `claimContent` checks and records in one synchronous step; the record is released only on a 4xx or `json.errors`, and kept after a 5xx, network error or unreadable response, because Reddit may have accepted the write
- **Smart User-Agent**: Auto-generates Reddit-compliant User-Agent format (`typescript:reddit-mcp-server:<version> (by /u/USERNAME)`) when username is provided

### Response Caching (Rate-Limit Relief)

Read-only GET requests are cached in-memory to reduce pressure on Reddit's rate limits (60-100 req/min with OAuth) and on the free Arctic Shift archive. Configured via `REDDIT_CACHE` (default `on`, set `off` to disable) and `REDDIT_CACHE_MAX_MB` (default `50`).

- **Adaptive TTLs** (`src/client/response-cache.ts`): volatile listings (hot/new/rising) and comment threads cache for 60s; top/controversial, search, and user/subreddit `about` cache for 300s; everything else 120s.
- **Bounded LRU**: total cached bytes are capped at `REDDIT_CACHE_MAX_MB`; least-recently-used entries are evicted first. A single response larger than the cap is never cached.
- **Scope**: only successful `GET` responses are cached, keyed by full URL. Write operations and auth requests are never cached. The cache layer lives in `RedditClient.makeRequest`, which re-wraps cached bodies in a fresh `Response` (a fetch body can only be consumed once).
- Only active when enabled; when disabled the client behaves exactly as before (raw `Response` passthrough).

### Identifier Validation (Path Injection)

Every subreddit, username, and thing ID is model-supplied, so `src/utils/reddit-identifiers.ts` normalizes and validates each one before it reaches a URL. Interpolating them raw was a path-injection hole: URL parsing resolves dot segments, so a `subreddit` of `../../api/v1/me` escapes `/r/{sub}/about.json` and steers the OAuth bearer token to a different endpoint, and an embedded `?`/`&` injects query parameters.

- **`normalizeSubreddit`** — strips `r/`, `/r/`, trailing slashes; allows `+`-joined multireddits and `u_` profile subreddits; `""` still means the home feed.
- **`normalizeUsername`** — strips `u/`, `/u/`, `/user/`.
- **`normalizeThingId` / `normalizeFullname`** — bare base36 id, or a `t1_`/`t3_` fullname with the explicit kind preserved over the supplied default.
- Every returned value matches `[A-Za-z0-9_+-]+`, which is already URL-path-safe. No `encodeURIComponent` is applied, because encoding the `+` in `r/science+space` would break it. The one exception is `this.username` from the environment (used by `get_my_overview`/`get_my_saved`), which is encoded rather than validated — a bad env value should not throw out of an `Either`-returning method.
- Validators throw `ValidationError` from inside the `Try` bodies in `reddit-client.ts`, so failures surface as a `Left` before any request is made — including before the auth call.
- Write helpers are `deleteThing(thingId, defaultKind)` / `editThing(thingId, newText, defaultKind)`; `deletePost`/`deleteComment` and `editPost`/`editComment` are thin wrappers that pick `t3` or `t1`.

### Rate-Limit Retry (429)

`RedditClient.makeRequest` transparently retries HTTP 429 responses. Configured via `REDDIT_MAX_RETRIES` (default `3`, set `0` to disable).

- **Delay**: honors `Retry-After` (delta-seconds or HTTP-date), then `x-ratelimit-reset`; otherwise exponential backoff (`baseDelayMs * 2^attempt`).
- **Cap**: a single wait is bounded by `maxDelayMs` (60s); if the required wait exceeds the cap, it gives up and surfaces the typed `HttpError(429)` rather than blocking.
- **Implementation**: `fetchWithRetry` is recursive (functional style — no mutable loop) and `retryAfterMs` returns `Option<number>`. The 401 re-auth path also flows through it, so a post-reauth request gets 429 handling too.
- Retries apply to all requests (reads and writes); a 429 means the request was rejected, so retrying is safe.

### Pagination

Listing tools (`get_top_posts`, `browse_subreddit`, `search_reddit`, `get_user_posts`, `get_user_comments`) support Reddit's cursor pagination.

- Each accepts an optional `after` param (the cursor from a previous page) to fetch the next page.
- The client methods return `Page<T>` (`src/types.ts`): `{ items, after?, before? }`. `after`/`before` are surfaced only when Reddit returns a string cursor (its `null` is dropped), parsed by `listingCursor` in `RedditClient`.
- The MCP tools render `items` and append a "More results available — call again with after=…" footer (`nextPageHint`) when `page.after` is present, so an agent can walk pages.
- Forward paging only for now (`after`); `before` is returned but not yet accepted as input.

## Environment Setup

Environment variables (all but the four HTTP access ones below are read through `readEnv` in `src/utils/env.ts`, so a blank `KEY=` line counts as unset, matching a copied `.env.example`; so does an unfilled Claude Desktop `${user_config.<key>}` placeholder, though every `manifest.json` setting should still carry a `default`):

```bash
# Reddit API Credentials (optional — without them, reads are keyless, from the Arctic Shift archive)
REDDIT_CLIENT_ID=your_client_id
REDDIT_CLIENT_SECRET=your_client_secret
REDDIT_USER_AGENT=YourApp/1.0.0  # Optional, defaults to "typescript:reddit-mcp-server:<version> (by /u/<REDDIT_USERNAME or anonymous>)"

# Reddit User Credentials (optional, for write operations)
REDDIT_USERNAME=your_username
REDDIT_PASSWORD=your_password

# Authentication Mode (optional, defaults to 'auto'; 'anonymous' is deprecated)
REDDIT_AUTH_MODE=auto            # Options: auto, authenticated, anonymous, session (own risk)

# Safe Mode (optional, defaults to 'standard')
REDDIT_SAFE_MODE=standard        # Options: off, standard, strict

# Response Caching (optional, defaults to 'on')
REDDIT_CACHE=on                  # Options: on, off
REDDIT_CACHE_MAX_MB=50           # Cache size cap in MB (LRU eviction beyond this)

# Rate-Limit Retry (optional, defaults to 3)
REDDIT_MAX_RETRIES=3             # Retries on HTTP 429 with Retry-After backoff (0 disables)
REDDIT_ARCHIVE_MAX_RETRIES=1     # Retries of a throttled Arctic Shift query (default 1, at most 2, 0 disables)

# Transport Configuration
# TRANSPORT_TYPE=httpStream       # Serve Streamable HTTP at /mcp (default: stdio)
# HOST=127.0.0.1                  # HTTP bind address (default; the Docker image sets 0.0.0.0)
PORT=3000                          # HTTP server port (default: 3000)

# HTTP access, read by somamcp: blank counts as unset, a placeholder does not (a bearer token is always required unless turned off)
OAUTH_TOKEN=your_secret_token     # Unset: a new random token at every start, printed to stderr
# HTTP_ALLOWED_ORIGINS=http://localhost:6274  # Web origins whose pages may call the server
# HTTP_ALLOWED_HOSTS=mcp.example.com          # Host names the server answers to
# HTTP_ALLOW_UNAUTHENTICATED=true             # Turn the token off, while OAUTH_TOKEN is unset (not recommended)
```

### Quick Start Examples

**Zero-setup (keyless: the Arctic Shift archive, most read tools):**

```bash
npx reddit-mcp-server
```

**Full access (OAuth):**

```bash
export REDDIT_CLIENT_ID=your_client_id
export REDDIT_CLIENT_SECRET=your_client_secret
npx reddit-mcp-server
```

**With Safe Mode for write operations:**

```bash
export REDDIT_CLIENT_ID=your_client_id
export REDDIT_CLIENT_SECRET=your_client_secret
export REDDIT_USERNAME=your_username
export REDDIT_PASSWORD=your_password
export REDDIT_SAFE_MODE=standard
npx reddit-mcp-server
```

### Transport Modes

The server defaults to stdio mode for MCP client compatibility:

- **Running directly**: `node dist/index.js` → stdio mode (default)
- **Running via npx**: `npx reddit-mcp-server` → stdio mode
- **Running via Docker**: Set `TRANSPORT_TYPE=httpStream` for HTTP server on port 3000
- **Force HTTP mode**: Set `TRANSPORT_TYPE=httpStream` or `TRANSPORT_TYPE=http`

### HTTP Access

The HTTP server requires a bearer token. The check is somamcp's `createHttpAccess`, reading the token from `OAUTH_TOKEN`; fix a problem with it there, not here:

- **On by default** since 2.3.0. Only `HTTP_ALLOW_UNAUTHENTICATED=true` turns it off, and only while `OAUTH_TOKEN` is unset: a token that is set always counts. `OAUTH_ENABLED` is ignored: old examples shipped `OAUTH_ENABLED=false`, so honoring it would leave those setups open
- **Without a token**, the `Host` must be loopback or in `HTTP_ALLOWED_HOSTS`, and any `Origin` must be in `HTTP_ALLOWED_ORIGINS`. This stops websites and DNS rebinding, not a LAN client, which can forge `Host`
- **With a token**, the `Host` is checked only when `HTTP_ALLOWED_HOSTS` is set
- **Token options**:
  - Provide your own: `OAUTH_TOKEN=your-secure-token`
  - Auto-generate: when `OAUTH_TOKEN` is unset or empty, the server creates a random 64-hex-character token and prints it at startup
- **Usage**: Include `Authorization: Bearer <token>` header in requests to `/mcp`
- **Responses**: no or malformed header → 401 with `WWW-Authenticate: Bearer`; wrong token → 403; both with a JSON `error`, on both `/mcp` and `/health/detail`. Ignored on stdio
- **With the token off**, `/health/detail` always answers 401

Example request:

```bash
curl -H "Authorization: Bearer your-token" http://localhost:3000/mcp
```

## Key Implementation Details

1. **Error Handling**: Client methods return `Either<RedditError, T>`; each tool folds it into its text or a `toolError` result (`isError: true`), never a throw
2. **Rate Limiting**: Built into the Reddit client to respect API limits
3. **Token Refresh**: Automatic when tokens expire via authentication checks
4. **Singleton Client**: Ensures single authenticated instance across all tools
5. **Thing IDs**: Reddit uses prefixed IDs (t3* for posts, t1* for comments). The client methods handle both prefixed and non-prefixed IDs automatically.
6. **Edit Operations**: Only self-text posts can be edited. Titles and link posts cannot be edited per Reddit API limitations.
7. **Delete Operations**: Deletions are permanent and cannot be undone. The content is removed but the post/comment ID remains.

### Intentionally Excluded (Policy Compliance)

The following Reddit API capabilities are intentionally NOT implemented per Reddit's Responsible Builder Policy:

- **Direct Messages/Private Messages**: Bots must get explicit consent for private communications
- **Voting (upvote/downvote)**: Manipulating Reddit features like voting or karma is prohibited
- **Bulk data export/scraping**: Reddit data must not be scraped for AI training or commercialized without approval

## Testing Approach

The project uses Vitest for testing:

- **Run tests**: `pnpm test`
- **Watch mode**: `pnpm test:watch`
- **Coverage**: `pnpm test:coverage`
- **Manual testing**: Use the MCP inspector (`pnpm inspect`)
- Test both authenticated and unauthenticated flows
- Verify error handling for invalid inputs and API failures

## Common Development Tasks

1. **Adding a new Reddit tool**:
   - Add method to RedditClient class (`src/client/reddit-client.ts`)
   - Define TypeScript types in `src/types.ts` if needed
   - Create MCP tool in main server (`src/index.ts`)
   - Add tests to `src/client/__tests__/reddit-client.test.ts`
   - Update documentation (README.md and CLAUDE.md)

2. **Modifying Reddit client**:
   - Update `src/client/reddit-client.ts`
   - Ensure backward compatibility with existing tools
   - Test both auth flows if authentication logic changes
   - Add comprehensive tests for new functionality

3. **Debugging**:
   - Use `pnpm inspect` to test tools interactively
   - Check authentication flow for auth issues
   - Verify environment variables are set correctly
   - Review console.error logs for Reddit API responses
   - Test with real Reddit API using test scripts (e.g., create test post, edit, delete)

## Releasing / Version Bumping

**CRITICAL**: Three files must stay in lockstep on every release:

- `package.json` — `.version`
- `server.json` — `.version` AND `.packages[0].version`
- `manifest.json` — `.version`

`npm version <patch|minor|major>` only bumps `package.json`. CI's `prepublishOnly` runs `pnpm check:versions` and **will fail the publish** if the other two drift (this has bitten v1.4.6 — see commit `49f232e`).

### Correct release workflow

```bash
# 1. Make sure check:versions passes BEFORE bumping
pnpm check:versions

# 2. Bump package.json without committing/tagging yet
npm version patch --no-git-tag-version

# 3. Hand-edit server.json (both version fields) and manifest.json to match
#    Or use sed/jq — the file structure is stable

# 4. Verify, validate, then commit + tag together
pnpm check:versions
pnpm validate
git add package.json server.json manifest.json pnpm-lock.yaml
git commit -m "x.y.z"
# -a matters: --follow-tags pushes ANNOTATED tags only (see below)
git tag -a "v$(node -p "require('./package.json').version")" -m "v$(node -p "require('./package.json').version")"
git push --follow-tags

# 5. Confirm the tag actually landed — the publish workflow triggers on the tag, not on main
git ls-remote --tags origin | grep "v$(node -p "require('./package.json').version")"
```

**GOTCHA: a lightweight tag is silently not pushed.** `git push --follow-tags` pushes only _annotated_ tags, so a bare `git tag v1.5.2` stays local. The commit goes up, `git push` reports success, and the publish workflow never fires — no error anywhere. This bit v1.5.2. Either tag with `-a` as above, or push the tag explicitly:

```bash
git push origin "v$(node -p "require('./package.json').version")"
```

If you find a released commit on `main` with no npm publish, this is the first thing to check.

If you edit these JSON files with a script, run `pnpm format` afterwards — `JSON.stringify(j, null, 2)` expands the arrays oxfmt keeps on one line and produces a noisy diff.

### Or: use the `vbctp` skill, but stage the JSON files first

The `vbctp` skill runs `pnpm validate` → `npm version patch` → `git push --follow-tags`. `pnpm validate` does NOT include `pnpm check:versions` — only `prepublishOnly` does, which means the mismatch is only caught in CI. **Before invoking vbctp, bump server.json + manifest.json by hand and stage them**; `npm version` will then refuse to run (dirty tree), so commit those changes first, then run vbctp.

`npm version` creates an annotated tag, so vbctp's `--follow-tags` does push it. The lightweight-tag trap above applies only when you tag by hand.

### Long-term fix (not yet implemented)

A `"version"` npm lifecycle script can auto-sync the two JSON files and `git add` them, making `npm version patch` atomic. Pattern:

```json
"scripts": {
  "version": "tsx scripts/sync-versions.ts && git add server.json manifest.json"
}
```

Until that exists, treat the three-file sync as a manual checklist item.
