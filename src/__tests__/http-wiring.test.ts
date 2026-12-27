import { Option } from "functype"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type Config = { readonly authenticate?: (request: Request | undefined) => Promise<unknown> }
type StartOptions = { readonly transportType: string; readonly httpStream?: { readonly cors?: unknown } }

const { createServer, start } = vi.hoisted(() => {
  const start = vi.fn((_options: unknown) => Promise.resolve())
  return { start, createServer: vi.fn((_config: unknown) => ({ addTool: () => undefined, start })) }
})

vi.mock("somamcp/node", async (original) => ({
  ...(await original<object>()),
  createServer,
}))
vi.mock("../client/reddit-client", () => ({
  getRedditClient: () => Option({ keyless: true }),
  initializeRedditClient: () => ({ keyless: true }),
}))

async function startWith(env: Record<string, string>): Promise<{ config: Config; options: StartOptions }> {
  vi.stubEnv("REDDIT_AUTH_MODE", "anonymous")
  Object.entries(env).forEach(([name, value]) => vi.stubEnv(name, value))
  await import("../index")
  await vi.waitFor(() => expect(start).toHaveBeenCalled())
  return { config: createServer.mock.calls[0][0] as Config, options: start.mock.calls[0][0] as StartOptions }
}

const request = (headers: Record<string, string>) =>
  new Request("http://localhost:3000/mcp", { method: "POST", headers })

describe("how index.ts starts the server", () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    vi.spyOn(console, "error").mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it("requires the token over HTTP and sends no CORS headers", async () => {
    const { config, options } = await startWith({ TRANSPORT_TYPE: "httpStream", OAUTH_TOKEN: "secret" })
    expect(options.httpStream?.cors).toBe(false)
    await expect(config.authenticate?.(request({}))).rejects.toMatchObject({ status: 401 })
    await expect(config.authenticate?.(request({ authorization: "Bearer secret" }))).resolves.toBeDefined()
  })

  it.each([
    ["the opt-out left on beside a token", { OAUTH_TOKEN: "secret", HTTP_ALLOW_UNAUTHENTICATED: "true" }],
    ["OAUTH_ENABLED=false, as old examples shipped", { OAUTH_ENABLED: "false" }],
    ["a blank token", { OAUTH_TOKEN: "" }],
  ])("still requires a token with %s", async (_label, env) => {
    const { config } = await startWith({ TRANSPORT_TYPE: "httpStream", ...env })
    await expect(config.authenticate?.(request({ host: "localhost:3000" }))).rejects.toMatchObject({ status: 401 })
  })

  it("prints a generated token that works", async () => {
    vi.stubEnv("OAUTH_TOKEN", "")
    const { config } = await startWith({ TRANSPORT_TYPE: "httpStream" })
    const token = /Generated a token.*: ([0-9a-f]{64})/.exec(vi.mocked(console.error).mock.calls.join("\n"))?.[1]
    await expect(config.authenticate?.(request({ authorization: `Bearer ${token}` }))).resolves.toBeDefined()
  })

  it("opens to local clients when the token is turned off", async () => {
    vi.stubEnv("OAUTH_TOKEN", "")
    const { config } = await startWith({ TRANSPORT_TYPE: "httpStream", HTTP_ALLOW_UNAUTHENTICATED: "true" })
    await expect(config.authenticate?.(request({ host: "localhost:3000" }))).resolves.toBeDefined()
    await expect(config.authenticate?.(request({ host: "attacker.example" }))).rejects.toMatchObject({ status: 403 })
  })

  it("warns at startup about an open server and about OAUTH_ENABLED", async () => {
    vi.stubEnv("OAUTH_TOKEN", "")
    await startWith({
      TRANSPORT_TYPE: "httpStream",
      HOST: "0.0.0.0",
      HTTP_ALLOW_UNAUTHENTICATED: "true",
      OAUTH_ENABLED: "false",
    })
    const logged = vi.mocked(console.error).mock.calls.join("\n")
    expect(logged).toContain("can use every tool, including posting and deleting")
    expect(logged).toContain("listens on 0.0.0.0")
    expect(logged).toContain("OAUTH_ENABLED does not turn the token off")
  })

  it("sends CORS headers only for listed origins", async () => {
    const { options } = await startWith({ TRANSPORT_TYPE: "http", HTTP_ALLOWED_ORIGINS: "https://app.example.com" })
    expect(options.httpStream?.cors).toEqual({ origin: ["https://app.example.com"] })
  })

  it("lets stdio through", async () => {
    const { config, options } = await startWith({ TRANSPORT_TYPE: "stdio" })
    expect(options.transportType).toBe("stdio")
    await expect(config.authenticate?.(undefined)).resolves.toBeDefined()
  })
})
