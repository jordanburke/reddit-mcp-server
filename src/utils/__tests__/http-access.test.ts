import { describe, expect, it } from "vitest"

import { readHttpAccess, refuseRequest } from "../http-access"

const generate = () => "generated"

function status(env: NodeJS.ProcessEnv, headers: Record<string, string>, path = "/mcp"): number {
  const request = new Request(`http://127.0.0.1:3000${path}`, { method: "POST", headers })
  return refuseRequest(request, readHttpAccess(env, generate)).fold(
    () => 200,
    (refusal) => refusal.status,
  )
}

describe("HTTP access with a token (the default)", () => {
  it.each([
    ["nothing set", {}],
    ["a blank token", { OAUTH_TOKEN: "" }],
    ["OAUTH_ENABLED=false, as old examples shipped", { OAUTH_ENABLED: "false" }],
    ["a mistyped opt-out", { HTTP_ALLOW_UNAUTHENTICATED: "1" }],
  ])("requires the generated token with %s", (_label, env: NodeJS.ProcessEnv) => {
    expect(status(env, { host: "localhost:3000" })).toBe(401)
    expect(status(env, { host: "localhost:3000", authorization: "Bearer " })).not.toBe(200)
    expect(status(env, { host: "localhost:3000", authorization: "Bearer generated" })).toBe(200)
  })

  it("accepts only OAUTH_TOKEN when it is set", () => {
    const env = { OAUTH_TOKEN: "secret" }
    expect(status(env, { host: "localhost", authorization: "Bearer secret" })).toBe(200)
    expect(status(env, { host: "localhost", authorization: "Bearer generated" })).toBe(403)
    expect(status(env, { host: "localhost", authorization: "Basic secret" })).toBe(401)
  })

  it("accepts any Host until HTTP_ALLOWED_HOSTS is set", () => {
    const authorization = "Bearer secret"
    expect(status({ OAUTH_TOKEN: "secret" }, { host: "nas.lan:3000", authorization })).toBe(200)
    const env = { OAUTH_TOKEN: "secret", HTTP_ALLOWED_HOSTS: "nas.lan, MCP.example.com:443" }
    expect(status(env, { host: "nas.lan:3000", authorization })).toBe(200)
    expect(status(env, { host: "mcp.example.com", authorization })).toBe(200)
    expect(status(env, { host: "localhost:3000", authorization })).toBe(200)
    expect(status(env, { host: "attacker.example", authorization })).toBe(403)
  })
})

describe("HTTP access with HTTP_ALLOW_UNAUTHENTICATED=true", () => {
  const open = { HTTP_ALLOW_UNAUTHENTICATED: "true" }

  it.each(["localhost:3000", "127.0.0.1:3000", "[::1]:3000"])("accepts a local client on %s", (host) => {
    expect(status(open, { host })).toBe(200)
  })

  it.each(["attacker.example", "attacker.example:3000", "localhost.attacker.example", "127.0.0.1.nip.example", ""])(
    "refuses Host %j",
    (host) => {
      expect(status(open, { host })).toBe(403)
    },
  )

  it("accepts a Host listed in HTTP_ALLOWED_HOSTS", () => {
    expect(status({ ...open, HTTP_ALLOWED_HOSTS: "reddit-mcp" }, { host: "reddit-mcp:3000" })).toBe(200)
  })

  it.each(["https://attacker.example", "http://localhost:8080", "null"])("refuses a page from %s", (origin) => {
    expect(status(open, { host: "localhost:3000", origin })).toBe(403)
  })

  it("accepts a page only from a listed origin", () => {
    const env = { ...open, HTTP_ALLOWED_ORIGINS: "http://localhost:6274/" }
    expect(status(env, { host: "localhost:3000", origin: "http://localhost:6274" })).toBe(200)
    expect(status(env, { host: "localhost:3000", origin: "http://localhost:6275" })).toBe(403)
  })

  it.each(["/health/detail", "/%68ealth/detail", "/health%2Fdetail", "/mcp/", "/%6dcp"])("keeps %s closed", (path) => {
    expect(status(open, { host: "localhost:3000" }, path)).toBe(401)
  })
})

describe("allow-list entries that can't be read", () => {
  it("reports a host given as a URL instead of allowing it", () => {
    const access = readHttpAccess({ HTTP_ALLOWED_HOSTS: "https://mcp.example.com, nas.lan" }, generate)
    expect(access.allowedHosts).toEqual(["nas.lan"])
    expect(access.ignored).toEqual(["HTTP_ALLOWED_HOSTS: https://mcp.example.com"])
  })

  it("drops wildcards and entries that aren't origins", () => {
    const env = { HTTP_ALLOWED_ORIGINS: "*, null, example.com, https://app.example.com/path" }
    const access = readHttpAccess(env, generate)
    expect(access.allowedOrigins).toEqual(["https://app.example.com"])
    expect(access.ignored).toHaveLength(3)
  })
})
