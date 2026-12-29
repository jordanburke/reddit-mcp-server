#!/usr/bin/env node

declare const __VERSION__: string

// Force stdio mode for CLI/npx usage (unless explicitly overridden)
// A blank value (TRANSPORT_TYPE=) counts as unset, as it does in index.ts.
if ((process.env.TRANSPORT_TYPE ?? "").trim() === "") process.env.TRANSPORT_TYPE = "stdio"

// Handle command line arguments BEFORE any other imports
const args = process.argv.slice(2)

if (args.includes("--version") || args.includes("-v")) {
  console.log(__VERSION__)
  process.exit(0)
}

if (args.includes("--help") || args.includes("-h")) {
  console.log(`
Reddit MCP Server v${__VERSION__}

Usage: reddit-mcp-server [options]

Options:
  -v, --version        Show version number
  -h, --help           Show help

This is an MCP server, not an interactive CLI. In stdio mode (the default here) it
expects an MCP client such as Claude Desktop or Claude Code on stdin/stdout.
  Test interactively: npx @modelcontextprotocol/inspector npx reddit-mcp-server
  Run as HTTP:        TRANSPORT_TYPE=httpStream npx reddit-mcp-server

Environment Variables:
  REDDIT_CLIENT_ID      Reddit API client ID (optional; without it, reads are keyless)
  REDDIT_CLIENT_SECRET  Reddit API client secret (optional, used with the client ID)
  REDDIT_USERNAME       Reddit username (optional, for write operations)
  REDDIT_PASSWORD       Reddit password (optional, for write operations)
  REDDIT_USER_AGENT     Custom user agent (optional)
  REDDIT_AUTH_MODE      Authentication mode: auto, authenticated, session (default: auto; anonymous is deprecated)
  REDDIT_SESSION_COOKIE Cookie header from a signed-in reddit.com browser session (requires REDDIT_AUTH_MODE=session)
                        USE AT YOUR OWN RISK: Reddit may suspend or permanently ban your account
  REDDIT_SESSION_COOKIE_FILE  File holding that cookie header (alternative to REDDIT_SESSION_COOKIE)
  REDDIT_SESSION_WRITES Let the write tools act as your account in session mode: on, off (default: off)
  REDDIT_SAFE_MODE      Spam protection: off, standard, strict (default: standard)
  REDDIT_BOT_DISCLOSURE Bot disclosure footer: auto, off (default: off)
  REDDIT_BOT_FOOTER     Custom bot footer text (optional, used with REDDIT_BOT_DISCLOSURE=auto)
  TRANSPORT_TYPE        Set to httpStream to serve Streamable HTTP at /mcp (default: stdio)
  PORT, HOST            HTTP port and bind address (defaults: 3000, 127.0.0.1)
  OAUTH_TOKEN           Bearer token HTTP clients must send (default: generated and printed at every start)
  HTTP_ALLOWED_ORIGINS  Web origins whose pages may call the HTTP server, comma-separated (default: none)
  HTTP_ALLOWED_HOSTS    Host names the HTTP server answers to, comma-separated (see the README)
  HTTP_ALLOW_UNAUTHENTICATED  Set to true, with no OAUTH_TOKEN, to serve HTTP without a token (not recommended)

Without OAuth credentials, reads come from the Arctic Shift archive, a third-party copy
of Reddit. Reddit closes its public API in March 2027.

For more information, visit: https://github.com/jordanburke/reddit-mcp-server
`)
  process.exit(0)
}

// Import and start server if not showing version/help
async function main() {
  await import("./index.js")
}

void main().catch(console.error)
