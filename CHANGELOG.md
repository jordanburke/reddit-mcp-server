# Changelog

All notable changes to this project will be documented in this file.

## [2.5.0] - 2026-12-30

### Added

- `REDDIT_AUTH_MODE=session` with `REDDIT_SESSION_COOKIE` or `REDDIT_SESSION_COOKIE_FILE`: use a signed-in reddit.com browser session instead of a registered API app. The server mints a short-lived OAuth bearer from the cookie, refreshes it before it expires, and resolves the account from `/api/v1/me` (`REDDIT_USERNAME` is ignored). The mode is read-only unless `REDDIT_SESSION_WRITES=on`. `auto` ignores the cookie, and a malformed cookie fails at startup with a message that does not repeat its value. **USE AT YOUR OWN RISK: Reddit may suspend or permanently ban your account.** This mode presents itself to Reddit as Reddit's own website, with that website's client ID and a browser User-Agent. Search may answer 403, and Reddit allows about 100 requests per 10 minutes. Thanks to [Sheldontao](https://github.com/Sheldontao)

## [2.4.0] - 2026-12-27

### Changed

- The HTTP token check now comes from somamcp 2.22.0. The settings keep their names, and stdio is unchanged. What differs:
  - A token in `OAUTH_TOKEN` always counts, even with `HTTP_ALLOW_UNAUTHENTICATED=true`. To run without a token, unset `OAUTH_TOKEN` too
  - Refused requests get a JSON body with an `error`, and a 401 carries `WWW-Authenticate: Bearer`
  - `Bearer` is accepted in any letter case, and with more than one space after it
  - Spaces around a setting are ignored, so `HTTP_ALLOW_UNAUTHENTICATED="true "` now turns the token off
  - `HTTP_ALLOWED_HOSTS` entries with `*`, `@`, `?`, `#` or `\` are ignored with a startup warning. With a token and no readable entry left, any host name is accepted
  - The server warns at startup when `OAUTH_TOKEN` is shorter than 16 characters
  - An unfilled Claude Desktop placeholder (`${user_config.<key>}`) in `OAUTH_TOKEN` is now used as the token itself. It used to count as unset. Set a real token

## [2.3.0] - 2026-12-26

### Security

- The HTTP server let any website you had open call its tools, and the Docker examples opened it to the network with no token. With `REDDIT_USERNAME` and `REDDIT_PASSWORD` set, that included posting, editing and deleting. stdio, the default, was not affected

### Changed

- HTTP and Docker now require a bearer token. Set `OAUTH_TOKEN` and send `Authorization: Bearer <token>`; without it, the server generates a token at every start and prints it. `OAUTH_ENABLED` is ignored. To run without a token, set `HTTP_ALLOW_UNAUTHENTICATED=true`
- Browser clients work only from origins listed in `HTTP_ALLOWED_ORIGINS`. The server used to allow every origin
- With the token off, requests must use `localhost` or a name in `HTTP_ALLOWED_HOSTS`. With a token, that list is optional
- The Docker examples publish the port on `127.0.0.1` only. Use `3000:3000` to let other machines connect
- somamcp 2.21.0 and functype 2.6.1. stdio and HTTP responses are unchanged by the update

### Fixed

- The health check in `docker-compose.yml` calls `127.0.0.1`. It called `localhost`, which resolves to IPv6 in the container, where the server does not listen, so the container always showed as unhealthy

## [2.2.0] - 2026-12-19

### Added

- `REDDIT_ARCHIVE_MAX_RETRIES` sets how many times a throttled or timed-out Arctic Shift query is retried (#47, closes #46). The default is `1`, as before. Set `2` for a second retry, the most allowed, or `0` for none. Without a reset header, the wait doubles from 3 to 6 seconds on the second retry

### Changed

- `search_reddit`, `get_user_posts`, `get_user_comments` and `get_post_comments` show times in UTC, such as `2023-11-14 22:13:20 UTC`, instead of the server's local time with no label (#57). Anything that parses the old format needs updating
- somamcp 2.19.0. stdio and HTTP responses are unchanged

## [2.1.0] - 2026-12-16

### Changed

- Reddit has shut off its RSS feeds, so the server no longer uses them. Without credentials:
  - Every read now comes from the Arctic Shift archive
  - `hot`, `top`, `rising` and `controversial` return the archive's newest posts for one subreddit, headed "Newest posts" and with a note that they aren't ranked. The archive has no ranking, so `time_filter` is ignored. Set `REDDIT_CLIENT_ID` and `REDDIT_CLIENT_SECRET` for ranked listings
  - The home feed and multireddits (`a+b`) return an error that says to set credentials, and a Reddit `t3_` cursor returns an invalid-cursor error, all before any request is made. Name one subreddit, and pass the `after` value from a previous keyless call
- With credentials, `get_more_comments` rejects more than 100 comment ids with a clear error before calling Reddit (#52). Split longer lists into several calls. Without credentials it is unchanged
- The engagement-time advice uses the post's UTC hour instead of the server's local hour, and the peak-hours message says "UTC" (#54)
- somamcp 2.15.0, which moves to hono 5 and the MCP SDK 2.5. stdio and HTTP responses are unchanged. hono 5 declares Node 22.12 or later; this server gave the same stdio and HTTP output on Node 20.19 and 22.11 in testing, but an install with `engine-strict` set fails below 22.12

### Fixed

- Safe Mode no longer blocks a retry with the same text after Reddit refuses a write with a 4xx or an error in its response, or after authentication fails (#49). After a 5xx, a network error or an unreadable response the text stays blocked, because Reddit may have accepted the write

### Removed

- The `fast-xml-parser` dependency, which only the RSS client used

## [2.0.4] - 2026-12-14

### Fixed

- The Claude Desktop extension no longer exits at launch when its optional settings are left blank (#48). Desktop fills a setting's `${user_config.<key>}` placeholder only from a saved value or a default, and no setting had a default, so the placeholder text reached the server: Safe Mode failed validation and the server exited; with Safe Mode set, the placeholder credentials failed every read with a 401. Every setting in `manifest.json` now has a default, and the server treats an unfilled placeholder as unset. Blank settings now start keyless and read-only

### Changed

- Every dependency is updated to its latest release: functype 2.6.0, somamcp 2.14.0, and the latest patches of `@types/node`, msw, rimraf, tsdown and tsx. Fresh npm installs already resolved functype 2.6.0 and somamcp 2.14.0; the `.mcpb` bundle and the Docker image now ship them too

## [2.0.3] - 2026-11-26

### Changed

- Every dependency is updated to its latest release: functype 2.2.2, somamcp 2.11.1, ts-builds 5.0.0, `@types/node` 26 and the latest patches of dotenv, fast-xml-parser, msw, rimraf and tsdown
- From somamcp, over HTTP the server advertises only the `logging` and `tools` capabilities. `prompts/list`, `resources/list` and `resources/templates/list`, which returned empty lists, now answer "method not found". The server registers no prompts or resources, and stdio is unchanged
- From somamcp, an invalid-argument error names the argument, as in `limit: Too big: expected number to be <=100`
- The random HTTP bearer token is built only when `OAUTH_TOKEN` is unset, instead of on every start

## [2.0.2] - 2026-11-14

### Fixed

- In `auto` mode, a failed startup credential check (Reddit rejects the client id or secret, or can't be reached) no longer stops the server. It logs a warning and starts, so registries that start it with placeholder credentials, such as Glama, can list its tools. Each tool call that needs OAuth retries authentication and reports the error. `REDDIT_AUTH_MODE=authenticated` still exits at startup
- Startup logs say "User credentials set for" instead of "User authenticated as", since the username and password are not checked at startup, and the keyless message notes that Reddit said it would end RSS feeds on 2026-11-13

## [2.0.1] - 2026-10-31

### Fixed

- A blank environment value (`KEY=`, as in a copied `.env.example`) now counts as unset everywhere:
  - `OAUTH_TOKEN=` with `OAUTH_ENABLED=true` generated no token and rejected every HTTP request; the server now generates one and prints it
  - `REDDIT_AUTH_MODE=authenticated` with blank `REDDIT_CLIENT_ID`/`REDDIT_CLIENT_SECRET` started keyless; it now fails at startup, as documented
  - Blank `REDDIT_USERNAME`/`REDDIT_PASSWORD` counted as write credentials, so `test_reddit_mcp_server` reported write access and the write tools' credential checks passed
  - Blank `PORT` and `HOST` gave a `NaN` port and an empty bind address; they now default to 3000 and 127.0.0.1
  - Blank `REDDIT_AUTH_MODE` and `REDDIT_SAFE_MODE` stopped the server with an "invalid mode" error; they now default to `auto` and `standard`
  - Blank `REDDIT_MAX_RETRIES` turned off 429 retries; it now defaults to 3
  - Blank `REDDIT_USER_AGENT` sent an empty `User-Agent` to Reddit; the server now uses its auto-generated agent
  - Blank `REDDIT_BOT_FOOTER` with `REDDIT_BOT_DISCLOSURE=auto` posted no disclosure; the built-in footer is used

### Changed

- The README, CLAUDE.md, ROADMAP, SECURITY, `.env.example`, `manifest.json` and `server.json` descriptions, CLI help and startup message are brought up to date with 2.0 and Reddit's API shutdown, citing Reddit's 2026-09-30 announcements
- The CHANGELOG gains entries for 1.5.1 through 1.7.2

## [2.0.0] - 2026-10-31

A major version because HTTP clients lose `/sse` and `/ready`, and invalid arguments change shape. Stdio clients (Claude Desktop, Claude Code, `npx`) see no change.

### Changed

- The server runs on [somamcp](https://github.com/sapientsai/somamcp) 2.2 (MCP TypeScript SDK 2.x) instead of FastMCP. Tool names, descriptions and parameters are unchanged; tools now also carry a top-level `title`, and their input schemas are JSON Schema draft 2020-12
- Tool errors read as plain text: `Failed to search: …` instead of `Tool 'search_reddit' execution failed: Failed to search: …`, still with `isError: true`
- Invalid tool arguments come back as a tool result with `isError: true` (`Invalid arguments for tool 'get_user_posts': Too big: …`), not a JSON-RPC `-32602` protocol error, and the message no longer names the field
- HTTP serving is stateless: no `Mcp-Session-Id`, and `GET`/`DELETE /mcp` answer 405. MCP SDK clients handle this
- `/health` answers JSON (`{"name":"reddit-mcp-server","status":"running"}`) instead of the text `✓ Ok`. `/health/detail` is new and takes the bearer token when `OAUTH_ENABLED=true`; with OAuth off it always answers 401
- Requests over 4 MiB get 413
- 401 and 403 responses carry the standard reason phrases instead of custom ones; the status codes are unchanged
- The Docker Compose health check probes `/health` instead of `/`, which was always 404
- The Docker build downloads pnpm's native binary once per platform, with retries, in a cached layer. The runtime image runs on node alone, without pnpm, and shrinks from 129 MB to 72 MB
- `manifest.json` lists all 25 tools; it listed 15
- `functype` 1.22; `somamcp` 2.2.1, so `/health/detail` answers a wrong token with 403, as `/mcp` does

### Removed

- The legacy SSE endpoint (`/sse`). HTTP clients use Streamable HTTP at `/mcp`
- `/ready`. Use `/health`

### Unchanged on purpose

- CORS: preflight and responses still allow any origin, as under FastMCP
- Keepalive: HTTP responses stream as SSE with periodic keepalive frames, as FastMCP's pings did, so idle-timeout proxies don't cut long tool calls

## [1.7.2] - 2026-10-30

### Changed

- Keyless list output (search, user posts, user comments) omits the archive's lagging scores and comment counts; keyless `get_reddit_post` replaces its stats with a note and drops the engagement analysis built on them
- Arctic Shift throttling (HTTP 429 or "Timeout") retries once after the `X-RateLimit-Reset` time, capped at 10 seconds; a second failure says when to retry

### Fixed

- Subreddit and user search results no longer show blank post-only fields (author, comments)
- `get_subreddit_info` no longer prints an empty Community Analysis for mid-size subreddits

## [1.7.1] - 2026-10-28

### Fixed

- Keyless search no longer reports the default `relevance` sort as ignored, and subreddit search reports its subscriber order
- `get_reddit_post` no longer prints an empty Engagement Analysis
- The publish workflow waits up to 15 minutes for the npm tarball and logs in to the MCP Registry after that wait

## [1.7.0] - 2026-10-28

### Added

- Keyless reads through the [Arctic Shift](https://github.com/ArthurHeitmann/arctic_shift) archive, a free third-party Reddit archive, for posts, comment threads, users, subreddit info and rules, and search within a subreddit. Ranked listings stay on RSS and fall back to the archive's newest posts when RSS fails. Every archive result says where it came from
- `get_post_comments` lists the ids of collapsed comments, so `get_more_comments` can expand them
- `test_reddit_mcp_server` reports whether reads come from Reddit's API or keyless sources

### Changed

- Dependencies updated to latest, with ts-builds 4 and pnpm 12; Node pinned to 24.21.0 for npm publishing

## [1.6.3] - 2026-09-27

### Fixed

- Link posts show their body text as well as their URL, and comment truncation limits are higher
- stdio mode warns when stdin is a terminal, which means no MCP client is attached

## [1.6.2] - 2026-09-18

### Changed

- fastmcp 4.20

### Fixed

- The publish workflow waits for npm before publishing to the MCP Registry

## [1.6.1] - 2026-09-17

### Added

- `save_content` and `unsave_content`

### Fixed

- `search_reddit` with `type=sr` or `type=user` always returned no results
- The publish workflow tolerates an npm version that is already published

## [1.6.0] - 2026-09-17

### Added

- RSS fallback: `browse_subreddit` and `get_top_posts` work without OAuth credentials

### Deprecated

- `REDDIT_AUTH_MODE=anonymous`, because Reddit blocks unauthenticated API requests; it is now an alias for `auto` without credentials

## [1.5.3] - 2026-08-08

### Changed

- The README documents Reddit's IP block on unauthenticated requests

## [1.5.2] - 2026-08-08

### Security

- Subreddit names, usernames and thing ids are validated before they reach a request URL. A crafted value such as `../../api/v1/me` could previously steer the OAuth token to a different Reddit endpoint
- SECURITY.md and private vulnerability reporting

### Fixed

- When Reddit IP-blocks unauthenticated requests, the error says so and points to OAuth credentials, instead of reading as a private subreddit

## [1.5.1] - 2026-07-01

### Changed

- Richer tool descriptions and parameter docs

## [1.5.0] - 2026-06-22

### Added

- Cursor pagination (`after`) on listing tools: `get_top_posts`, `browse_subreddit`, `search_reddit`, `get_user_posts`, `get_user_comments` (tools render a "more results" hint with the next cursor)
- Rate-limit resilience: transparent HTTP 429 retry honoring `Retry-After`/`x-ratelimit-reset` with exponential-backoff fallback (`REDDIT_MAX_RETRIES`, default 3)
- `get_subreddit_rules` — a subreddit's posting rules
- `get_post_flairs` — available link flairs; `create_post` now accepts `flair_id`/`flair_text`
- `get_more_comments` — expand truncated "load more" comment stubs via `/api/morechildren`
- Authenticated-user reads: `get_me`, `get_my_overview`, `get_my_saved`

### Changed

- Client error channel is now a typed discriminated ADT (`Either<RedditError, T>` — `HttpError`/`NotFoundError`/`ApiError`/`ValidationError`/`NotAuthenticatedError`/`UnknownError`) built on functype `Try`, replacing bare `Error`; observable error messages are unchanged
- Removed an unused duplicate set of tool modules (`src/tools/*`); tools are defined inline in the server entry

### Fixed

- `get_me` no longer crashes in read-only mode — it now returns a clear `NotAuthenticatedError` when `REDDIT_USERNAME` is not configured
- Flaky test failures caused by a duplicate `vi.mock` hoist race

## [1.0.7] - 2025-06-27

### Fixed

- Fixed server crash issue caused by stdout pollution in bin.js
- Cleaned up published package to only include necessary files (reduced from 112KB to 24KB)

### Added

- Search Reddit functionality (`search_reddit` tool)
- Get post comments with threaded display (`get_post_comments` tool)
- Get user posts (`get_user_posts` tool)
- Get user comments (`get_user_comments` tool)
- Comprehensive test suite for all new functionality

### Changed

- Migrated from axios to native fetch API
- Improved error handling and removed console output that violated MCP protocol

## [1.0.6] - 2025-06-27

### Added

- New Reddit API endpoints (had packaging issues, use 1.0.7 instead)

## [1.0.5] - 2025-06-27

### Changed

- Migrated from axios to fetch for HTTP requests
- Fixed linting errors and improved code formatting

## [1.0.4] and earlier

- Previous versions with axios-based implementation
