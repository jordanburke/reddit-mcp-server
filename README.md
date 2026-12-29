# Reddit MCP Server

A Model Context Protocol (MCP) server for interacting with Reddit - fetch posts, comments, user info, and **create content**.

[![npm version](https://img.shields.io/npm/v/reddit-mcp-server.svg)](https://www.npmjs.com/package/reddit-mcp-server)
[![npm downloads](https://img.shields.io/npm/dm/reddit-mcp-server.svg)](https://www.npmjs.com/package/reddit-mcp-server)
[![GitHub stars](https://img.shields.io/github/stars/jordanburke/reddit-mcp-server.svg?style=flat&logo=github)](https://github.com/jordanburke/reddit-mcp-server/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

<a href="https://glama.ai/mcp/servers/@jordanburke/reddit-mcp-server">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/@jordanburke/reddit-mcp-server/badge" alt="reddit-mcp-server MCP server" />
</a>

> **More from the same maintainer:** [MCP servers for Microsoft 365, FDA data, patents and more](https://sapientsai.com/mcp-servers/), and [Agent Todo](https://agent-todo.com), which puts Microsoft To Do, Google Tasks and Todoist inside Claude and ChatGPT.

## Reddit is closing its public API

Reddit announced on 2026-09-30 that it is ending RSS feeds and its public Data API, and moving apps to its Developer Platform ([r/redditdev post](https://www.reddit.com/r/redditdev/comments/1wubcvf/), [r/modnews post](https://www.reddit.com/r/modnews/comments/1wubgvt/)):

| Date       | What Reddit does                                                                                        |
| ---------- | ------------------------------------------------------------------------------------------------------- |
| 2026-10-31 | Stops accepting new requests for public API access                                                      |
| 2026-11-13 | Ends RSS feeds (they now answer "Not Found")                                                            |
| 2027-01-12 | Starts removing API access for apps and users that haven't registered or responded to Reddit's outreach |
| March 2027 | Closes public API access for all remaining apps and users                                               |

### What this server uses to keep working

The server reads from two sources and uses the best one you have:

| Source                                                                 | Needs                                         | Used for                                                            | Lasts until                                                                                                     |
| ---------------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Reddit's API (OAuth)                                                   | `REDDIT_CLIENT_ID` and `REDDIT_CLIENT_SECRET` | Every tool, with live data (writes also need username and password) | March 2027, per Reddit                                                                                          |
| [Arctic Shift](https://github.com/ArthurHeitmann/arctic_shift) archive | Nothing                                       | Most read tools without credentials                                 | No announced end. It's free, run by one volunteer, has no uptime guarantee, and gets its data from Reddit's API |

Arctic Shift is a third-party copy of Reddit, not Reddit's API, though it [collects its data through Reddit's API](https://github.com/ArthurHeitmann/arctic_shift/blob/master/file_content_explanations.md). Its scores and comment counts lag, and every result from it says so. See [Keyless Mode](#keyless-mode) for what each tool can do without credentials.

### What it means for you

- **You have OAuth credentials:** every read tool works. Write tools also need `REDDIT_USERNAME` and `REDDIT_PASSWORD`. Register your app at [developers.reddit.com/app-registration](https://developers.reddit.com/app-registration) before 2027-01-12, or Reddit may remove its access early.
- **You don't have credentials:** most read tools work with no setup. Reddit no longer accepts new API access requests, so new users run in keyless mode.
- **Reddit's RSS feeds are gone:** they were the only keyless source for ranked listings. Without credentials, hot, top, rising and controversial now return the archive's newest posts for one subreddit, and the home feed and multireddits need credentials.
- **After March 2027:** Reddit says public API access closes, and that is the path the OAuth tools use, so the write tools and the OAuth-only reads stop working. Arctic Shift says it collects all its data through Reddit's API, so the archive may stop getting new posts then. Keyless reads would still return what it already holds.

## Features at a Glance

| Feature                         | reddit-mcp-server  | Other Reddit MCPs  |
| ------------------------------- | :----------------: | :----------------: |
| **Create Posts**                | :white_check_mark: |        :x:         |
| **Reply to Posts/Comments**     | :white_check_mark: |        :x:         |
| **Edit Posts/Comments**         | :white_check_mark: |        :x:         |
| **Delete Posts/Comments**       | :white_check_mark: |        :x:         |
| **Spam Protection (Safe Mode)** | :white_check_mark: |        :x:         |
| **Bot Disclosure Footer**       | :white_check_mark: |        :x:         |
| **Policy Compliance Built-in**  | :white_check_mark: |        :x:         |
| Browse Subreddits               | :white_check_mark: | :white_check_mark: |
| Search Reddit                   | :white_check_mark: | :white_check_mark: |
| User Analysis                   | :white_check_mark: | :white_check_mark: |
| Post Comments                   | :white_check_mark: | :white_check_mark: |
| OAuth Auth (60-100 rpm)         | :white_check_mark: | :white_check_mark: |
| **Keyless mode (zero-setup)**   | :white_check_mark: |        :x:         |

## Quick Start

### Option 1: Claude Desktop Extension (Easiest)

Download and open the extension file - Claude Desktop will install it automatically:

**[Download reddit-mcp-server.mcpb](https://github.com/jordanburke/reddit-mcp-server/releases/latest/download/reddit-mcp-server.mcpb)**

### Option 2: NPX (No install required)

Add to your MCP config (Claude Desktop, Cursor, etc.). Credentials are optional: without them the server runs in [keyless mode](#keyless-mode), and with them you get live data and every tool.

```json
{
  "mcpServers": {
    "reddit": {
      "command": "npx",
      "args": ["reddit-mcp-server"],
      "env": {
        "REDDIT_CLIENT_ID": "your_client_id",
        "REDDIT_CLIENT_SECRET": "your_client_secret"
      }
    }
  }
}
```

### Option 3: Claude Code

```bash
REDDIT_CLIENT_ID=your_client_id REDDIT_CLIENT_SECRET=your_client_secret \
  claude mcp add --transport stdio reddit -- npx reddit-mcp-server
```

Leave out the two variables to run keyless.

## Features

### Read-only Tools

| Tool                      | Description                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| `get_reddit_post`         | Get a specific Reddit post with engagement analysis                                         |
| `get_top_posts`           | Get top posts from a subreddit or home feed                                                 |
| `browse_subreddit`        | Browse a subreddit/home feed by sort (hot, new, top, rising, controversial)                 |
| `get_post_comments`       | Get comments from a specific post with threading                                            |
| `get_more_comments`       | Expand collapsed comments in a thread (up to 100 ids per call with OAuth)                   |
| `get_user_info`           | Get detailed information about a Reddit user                                                |
| `get_user_posts`          | Get posts submitted by a specific user                                                      |
| `get_user_comments`       | Get comments made by a specific user                                                        |
| `get_subreddit_info`      | Get subreddit details and statistics                                                        |
| `get_subreddit_rules`     | Get a subreddit's posting rules                                                             |
| `search_reddit`           | Search for posts, subreddits, or users                                                      |
| `get_trending_subreddits` | Get currently trending subreddits (needs OAuth)                                             |
| `get_post_flairs`         | List a subreddit's available post flairs (needs OAuth)                                      |
| `get_me`                  | Get your own account info (needs OAuth and user credentials, or a web session)              |
| `get_my_overview`         | Get your own recent posts and comments (needs OAuth and user credentials, or a web session) |
| `get_my_saved`            | Get your saved posts and comments (needs OAuth and user credentials, or a web session)      |
| `test_reddit_mcp_server`  | Check server status and configuration                                                       |

Most read tools also work without credentials. See [Keyless Mode](#keyless-mode) for each tool's limits.

### Write Tools (Require User Credentials)

Write tools need Reddit's API, so they need OAuth credentials plus `REDDIT_USERNAME` and `REDDIT_PASSWORD`, or a [web session](#web-session-mode-no-api-app) (`REDDIT_AUTH_MODE=session` with `REDDIT_SESSION_COOKIE` and `REDDIT_SESSION_WRITES=on`, **at your own risk**), which already identifies the account. Reddit closes its public API in March 2027 ([details](#reddit-is-closing-its-public-api)).

| Tool             | Description                                    |
| ---------------- | ---------------------------------------------- |
| `create_post`    | Create a new post in a subreddit               |
| `reply_to_post`  | Post a reply to an existing post or comment    |
| `edit_post`      | Edit your own Reddit post (self-text only)     |
| `edit_comment`   | Edit your own Reddit comment                   |
| `save_content`   | Save a post or comment to your account         |
| `unsave_content` | Remove a post or comment from your saved items |
| `delete_post`    | Permanently delete your own post               |
| `delete_comment` | Permanently delete your own comment            |

## Configuration

### Environment Variables

| Variable                     | Required | Default        | Description                                                                                                                                             |
| ---------------------------- | -------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REDDIT_CLIENT_ID`           | No       | -              | Reddit app client ID (omit for keyless mode)                                                                                                            |
| `REDDIT_CLIENT_SECRET`       | No       | -              | Reddit app client secret                                                                                                                                |
| `REDDIT_USERNAME`            | No       | -              | Reddit username (for write operations)                                                                                                                  |
| `REDDIT_PASSWORD`            | No       | -              | Reddit password (for write operations)                                                                                                                  |
| `REDDIT_USER_AGENT`          | No       | Auto-generated | Custom User-Agent string                                                                                                                                |
| `REDDIT_AUTH_MODE`           | No       | `auto`         | Authentication mode: `auto`, `authenticated`, `session` (`anonymous` deprecated)                                                                        |
| `REDDIT_SESSION_COOKIE`      | No       | -              | Cookie header from a signed-in reddit.com browser session (only with `REDDIT_AUTH_MODE=session`). **Use at your own risk: Reddit may ban your account** |
| `REDDIT_SESSION_COOKIE_FILE` | No       | -              | File holding that cookie header (alternative to `REDDIT_SESSION_COOKIE`)                                                                                |
| `REDDIT_SESSION_WRITES`      | No       | `off`          | Let the write tools act as your account in session mode: `on`, `off`                                                                                    |
| `REDDIT_SAFE_MODE`           | No       | `standard`     | Write safeguards: `off`, `standard`, `strict`                                                                                                           |
| `REDDIT_BOT_DISCLOSURE`      | No       | `off`          | Bot disclosure footer: `auto`, `off`                                                                                                                    |
| `REDDIT_BOT_FOOTER`          | No       | Built-in       | Custom bot footer text (when disclosure is `auto`)                                                                                                      |
| `REDDIT_CACHE`               | No       | `on`           | In-memory caching of read requests: `on`, `off`                                                                                                         |
| `REDDIT_CACHE_MAX_MB`        | No       | `50`           | Cache size cap in MB (LRU eviction beyond this)                                                                                                         |
| `REDDIT_MAX_RETRIES`         | No       | `3`            | Retries on HTTP 429 with Retry-After backoff (`0` to disable)                                                                                           |
| `REDDIT_ARCHIVE_MAX_RETRIES` | No       | `1`            | Retries of a throttled Arctic Shift query (at most `2`, `0` to disable)                                                                                 |

Credentials are optional. See [Keyless Mode](#keyless-mode) for what works without them.

### Full MCP Config Example

```json
{
  "mcpServers": {
    "reddit": {
      "command": "npx",
      "args": ["reddit-mcp-server"],
      "env": {
        "REDDIT_CLIENT_ID": "your_client_id",
        "REDDIT_CLIENT_SECRET": "your_client_secret",
        "REDDIT_USERNAME": "your_username",
        "REDDIT_PASSWORD": "your_password",
        "REDDIT_SAFE_MODE": "standard"
      }
    }
  }
}
```

## Safe Mode (Spam Protection)

Protect your Reddit account from spam detection and bans with built-in safeguards. **Enabled by default** (`standard` mode) per Reddit's Responsible Builder Policy.

### Why Use Safe Mode?

Reddit's spam detection can flag accounts for:

- Rapid posting or commenting
- Duplicate or similar content
- Posting the same content across multiple subreddits
- Non-standard User-Agent strings

Safe Mode helps prevent these issues automatically.

### Mode Options

| Mode       | Write Delay | Duplicate Detection       | Use Case                       |
| ---------- | ----------- | ------------------------- | ------------------------------ |
| `off`      | None        | No                        | Explicit opt-out only          |
| `standard` | 2 seconds   | Last 10 items + cross-sub | **Default**, recommended       |
| `strict`   | 5 seconds   | Last 20 items + cross-sub | For cautious automated posting |

### Disable Safe Mode

Safe mode is enabled by default. To explicitly disable:

```bash
export REDDIT_SAFE_MODE=off
npx reddit-mcp-server
```

### What Safe Mode Does

1. **Rate Limiting**: Enforces minimum delays between write operations
2. **Duplicate Detection**: Blocks identical content from being posted twice. If Reddit clearly refuses a write, you can retry the same text. After a server error, network failure or unreadable response the block stays, because Reddit may have accepted the write
3. **Cross-Subreddit Detection**: Prevents posting the same content to multiple subreddits (per Reddit policy)
4. **Smart User-Agent**: Auto-generates Reddit-compliant User-Agent format when username is provided

## Bot Disclosure

Reddit's Responsible Builder Policy requires bots to disclose their automated nature. Enable automatic bot footers on all posted content:

```bash
export REDDIT_BOT_DISCLOSURE=auto
npx reddit-mcp-server
```

When enabled, a footer is appended to all posts, replies, and edits:

```
---
🤖 I am a bot | Built with reddit-mcp-server
```

Customize the footer with `REDDIT_BOT_FOOTER`:

```bash
export REDDIT_BOT_DISCLOSURE=auto
export REDDIT_BOT_FOOTER=$'\n\n---\n^(🤖 Custom bot footer text)'
```

## Authentication

### ⚠️ Reddit API Changes (2026)

**Reddit's unauthenticated API no longer works.** As of mid-2026, Reddit blocks unauthenticated API requests with HTTP 403, so reading Reddit's API needs OAuth credentials. `REDDIT_AUTH_MODE=anonymous` still exists, but it is now an alias for [keyless mode](#keyless-mode).

**Reddit is closing its public API.** See [Reddit is closing its public API](#reddit-is-closing-its-public-api) for the dates and what this server does about them.

Reddit closed self-service OAuth app creation in November 2025, and as of 2026-10-31 it accepts no new requests for public API access. Existing OAuth credentials keep working until March 2027 if the app is registered by 2027-01-12. Reddit starts removing access for unregistered apps on that date.

### Getting Credentials

**If you already have a Reddit app** (created at `/prefs/apps` before November 2025, or approved through Reddit's Developer Support): use your existing client ID and secret. They still work at 60-100 req/min. Register the app at [developers.reddit.com/app-registration](https://developers.reddit.com/app-registration) before 2027-01-12.

**If you don't have credentials**: Reddit no longer accepts new requests for public API access, so use [keyless mode](#keyless-mode).

### Mode Comparison

| Mode              | Rate Limit          | Setup Required    | Tools Available                                                                                                         | Best For      |
| ----------------- | ------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------- |
| `auto` (default)  | 60-100 req/min      | OAuth credentials | All tools                                                                                                               | Most users    |
| `authenticated`   | 60-100 req/min      | OAuth credentials | All tools                                                                                                               | Explicit mode |
| `auto` (no creds) | Shared, free        | None              | Most read tools ([Keyless Mode](#keyless-mode))                                                                         | New users     |
| `anonymous`       | Shared, free        | None              | Same as `auto` without credentials                                                                                      | Legacy alias  |
| `session`         | 100 / 10 min (seen) | Browser cookie    | Read tools, and write tools with `REDDIT_SESSION_WRITES=on`; search may fail ([own risk](#web-session-mode-no-api-app)) | No API app    |

If Reddit rejects your credentials at startup, `auto` logs a warning and starts anyway, and each tool call reports the error. `authenticated` and `session` exit instead.

### Web Session Mode (no API app)

> [!CAUTION]
> **USE AT YOUR OWN RISK. Reddit may suspend or permanently ban your account.**
>
> This mode signs in with your browser cookie and presents itself to Reddit as Reddit's own website: it uses that website's client ID, and sends a browser User-Agent by default. It is not an approved API app, and may conflict with Reddit's Responsible Builder Policy. You alone are responsible for what happens to your account. Don't use it with an account you can't afford to lose.

If you are signed in to reddit.com in a browser, the server can use that session instead of a registered API app. The mode is strictly opt-in: set `REDDIT_AUTH_MODE=session` and `REDDIT_SESSION_COOKIE` to the `Cookie` request header of any `www.reddit.com` request (it must contain `reddit_session`), or `REDDIT_SESSION_COOKIE_FILE` to a file holding that header. `auto` ignores the cookie.

How it works: the server exchanges the cookie for a ~24-hour OAuth bearer at `accounts.reddit.com/api/access_token`, sends it to `oauth.reddit.com`, and refreshes it before it expires. The default User-Agent in this mode is a browser User-Agent. In session mode the account is always resolved from `/api/v1/me`, so `REDDIT_USERNAME` is ignored and `get_my_overview` / `get_my_saved` read the cookie's account. A 403 from Reddit is returned as an error (it can mean a private subreddit, not only a block page).

Caveats:

- The cookie is a real credential. Keep it out of shell history, screenshots and commits; anyone holding it can act as the account.
- The cookie must be a single line containing `reddit_session`. A malformed cookie fails at startup with an error that does not repeat its value.
- `reddit_session` lasts about six months. If the browser signs out or the cookie expires, requests fail until you copy a fresh header.
- With writes on, they use the same bearer, so `REDDIT_SAFE_MODE` still applies. Reddit's rate limit for this token applies: in testing it allowed 100 requests per 10 minutes, not the 60-100 per minute of a registered app.
- `search_reddit` may not work. In testing, Reddit refused nearly every search in this mode with a 403.
- This mode is read-only by default. The cookie signs in as you, so set `REDDIT_SESSION_WRITES=on` only if you want the tools to post, edit, save and delete as your account.

```json
{
  "env": {
    "REDDIT_AUTH_MODE": "session",
    "REDDIT_SESSION_COOKIE": "reddit_session=...; token_v2=...",
    "REDDIT_SAFE_MODE": "standard"
  }
}
```

### Keyless Mode

Without OAuth credentials, reads come from the [Arctic Shift](https://github.com/ArthurHeitmann/arctic_shift) archive, a free third-party copy of Reddit run by one volunteer. It is not Reddit's API and has no uptime guarantee.

| Tool                                        | Keyless source | Limits                                                                                                 |
| ------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------ |
| `browse_subreddit`, `get_top_posts`         | Arctic Shift   | Newest posts only: the sort and `time_filter` are ignored; one subreddit, no home feed or multireddits |
| `get_reddit_post`                           | Arctic Shift   |                                                                                                        |
| `get_post_comments`                         | Arctic Shift   | Recent comments may be missing; no sort                                                                |
| `get_more_comments`                         | Arctic Shift   |                                                                                                        |
| `get_user_info`                             | Arctic Shift   | Account age estimated from first activity; status flags unknown                                        |
| `get_user_posts`, `get_user_comments`       | Arctic Shift   | Newest first only                                                                                      |
| `get_subreddit_info`, `get_subreddit_rules` | Arctic Shift   |                                                                                                        |
| `search_reddit`                             | Arctic Shift   | Posts need `subreddit`; `type=sr` matches name prefixes; no `type=user`                                |

**Archive caveats:** scores and comment counts lag, and are often 0 or 1 on recent posts. Keyword search on large subreddits is slow, and the archive throttles it. The server waits up to 10 seconds and retries once. Set `REDDIT_ARCHIVE_MAX_RETRIES=2` for a second retry, or `0` for none. If the last try fails, the error says when to try again. Every archive result ends with a note naming the source.

**Still needs OAuth:** `get_trending_subreddits`, `get_post_flairs`, `get_me`, `get_my_overview`, `get_my_saved`, `search_reddit` with `type=user`, and all write tools. A [web session](#web-session-mode-no-api-app) also provides these, and the write tools only with `REDDIT_SESSION_WRITES=on`.

### Read-Only Access (OAuth)

```json
{
  "env": {
    "REDDIT_CLIENT_ID": "your_client_id",
    "REDDIT_CLIENT_SECRET": "your_client_secret"
  }
}
```

### Write Operations (OAuth + User Credentials)

To create posts, reply, edit, or delete content, add your Reddit username and password:

```json
{
  "env": {
    "REDDIT_CLIENT_ID": "your_client_id",
    "REDDIT_CLIENT_SECRET": "your_client_secret",
    "REDDIT_USERNAME": "your_username",
    "REDDIT_PASSWORD": "your_password",
    "REDDIT_SAFE_MODE": "standard"
  }
}
```

## Development

### Commands

```bash
pnpm install        # Install dependencies
pnpm build          # Build TypeScript
pnpm dev            # Rebuild on every change
pnpm inspect        # Build and open the MCP inspector
pnpm validate       # Format, lint, typecheck, test and build
pnpm run ci         # validate's checks without fixing, as CI runs them (type `run`: `pnpm ci` is a clean install)
pnpm test           # Run tests
pnpm lint           # Lint code
pnpm format         # Format code
```

### CLI Options

```bash
npx reddit-mcp-server --version         # Show version
npx reddit-mcp-server --help            # Show help
```

## HTTP Server Mode

For Docker deployments or web-based clients, use HTTP transport:

```bash
TRANSPORT_TYPE=httpStream PORT=3000 node dist/index.js
```

- The MCP endpoint is Streamable HTTP at `/mcp`. Version 2.0 removed the legacy SSE endpoint (`/sse`) and `/ready`.
- The server binds `127.0.0.1` unless you set `HOST`. The Docker image sets `HOST=0.0.0.0`.
- `/health` answers `{"name":"reddit-mcp-server","status":"running"}` and needs no token.

### Access Token

The HTTP server requires a bearer token. Set your own so it survives restarts:

```bash
export OAUTH_TOKEN=$(openssl rand -hex 32)
TRANSPORT_TYPE=httpStream node dist/index.js
```

If `OAUTH_TOKEN` is unset or empty, the server generates a new one at every start and prints it. Send it with each request:

```bash
curl -H "Authorization: Bearer $OAUTH_TOKEN" \
     -H "Content-Type: application/json" \
     -H "Accept: application/json, text/event-stream" \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' \
     http://localhost:3000/mcp
```

A request with no token gets 401, and a wrong token gets 403.

`OAUTH_ENABLED` has no effect since 2.3.0. In earlier versions the token was off unless it was `true`.

### Browsers, Hosts and Running Without a Token

| Variable                     | Default | Description                                                                                                                                          |
| ---------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HTTP_ALLOWED_ORIGINS`       | None    | Web origins whose pages may call the server, comma-separated, such as `http://localhost:6274`                                                        |
| `HTTP_ALLOWED_HOSTS`         | Any     | Host names the server answers to, comma-separated, without `https://`. `localhost` always works. With the token off, the default is `localhost` only |
| `HTTP_ALLOW_UNAUTHENTICATED` | `false` | `true` turns the token off, unless `OAUTH_TOKEN` is set. Anyone who can reach the port can then use every tool, even to delete                       |

With the token off, the server answers only to `localhost` and the names in `HTTP_ALLOWED_HOSTS`, and refuses pages from origins you haven't listed. That stops websites, not other machines: a client on your network can send any host name. Keep the port on `127.0.0.1`.

## Docker

### Quick Start

```bash
# Pull and run
docker pull ghcr.io/jordanburke/reddit-mcp-server:latest

docker run -d \
  --name reddit-mcp \
  -p 127.0.0.1:3000:3000 \
  -e OAUTH_TOKEN=your_secret_token \
  -e REDDIT_CLIENT_ID=your_client_id \
  -e REDDIT_CLIENT_SECRET=your_client_secret \
  -e REDDIT_SAFE_MODE=standard \
  ghcr.io/jordanburke/reddit-mcp-server:latest
```

Generate the token with `openssl rand -hex 32`, and send it as shown in [Access Token](#access-token). Leave out the two Reddit credential variables to run the container keyless. To let other machines connect, publish `-p 3000:3000` instead.

### Docker Compose

```yaml
services:
  reddit-mcp:
    image: ghcr.io/jordanburke/reddit-mcp-server:latest
    ports:
      - "127.0.0.1:3000:3000"
    environment:
      - REDDIT_CLIENT_ID=${REDDIT_CLIENT_ID}
      - REDDIT_CLIENT_SECRET=${REDDIT_CLIENT_SECRET}
      - REDDIT_USERNAME=${REDDIT_USERNAME}
      - REDDIT_PASSWORD=${REDDIT_PASSWORD}
      - REDDIT_SAFE_MODE=standard
      - OAUTH_TOKEN=${OAUTH_TOKEN:?set OAUTH_TOKEN, for example with openssl rand -hex 32}
    restart: unless-stopped
```

### Build Locally

```bash
docker build -t reddit-mcp-server .
docker run -d --name reddit-mcp -p 127.0.0.1:3000:3000 --env-file .env reddit-mcp-server
```

## Reddit Responsible Builder Policy

This server is designed with [Reddit's Responsible Builder Policy](https://support.reddithelp.com/hc/en-us/articles/42728983564564-Responsible-Builder-Policy) in mind:

- **Safe mode on by default** — rate limiting and duplicate detection prevent spam
- **Cross-subreddit duplicate detection** — blocks identical content across subreddits
- **Bot disclosure support** — optional automated footer for transparency
- **No voting/karma manipulation** — upvote/downvote tools are intentionally excluded
- **No private messaging** — DM tools are intentionally excluded
- **Policy-aware AI instructions** — MCP server instructions remind AI assistants of data usage restrictions

## Credits

- Fork of [reddit-mcp-server](https://github.com/alexandros-lekkas/reddit-mcp-server) by Alexandros Lekkas
- Inspired by [Python Reddit MCP Server](https://github.com/Arindam200/reddit-mcp) by Arindam200

---

Maintained by [Jordan Burke](https://github.com/jordanburke) · **Affiliated with <a href="https://sapientsai.com/"><img src="https://sapientsai.com/images/logo.svg" alt="SapientsAI logo" width="18" align="absmiddle"></a> <a href="https://sapientsai.com/">SapientsAI</a>**
