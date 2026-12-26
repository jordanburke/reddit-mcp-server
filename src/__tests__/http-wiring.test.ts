import { Option } from "functype"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type Config = { readonly authenticate?: (request: Request | undefined) => Promise<unknown> }
type StartOptions = { readonly transportType: string; readonly httpStream?: { readonly cors?: unknown } }

const { createServer, start } = vi.hoisted(() => {
  const start = vi.fn((_options: unknown) => Promise.resolve())
  return { start, createServer: vi.fn((_config: unknown) => ({ addTool: () => undefined, start })) }
})

vi.mock("somamcp/node", () => ({ createServer }))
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

  it("sends CORS headers only for listed origins", async () => {
    const { options } = await startWith({ TRANSPORT_TYPE: "http", HTTP_ALLOWED_ORIGINS: "https://app.example.com" })
    expect(options.httpStream?.cors).toEqual({ origin: ["https://app.example.com"] })
  })

  it("adds no check on stdio", async () => {
    const { config, options } = await startWith({ TRANSPORT_TYPE: "stdio" })
    expect(options.transportType).toBe("stdio")
    expect(config.authenticate).toBeUndefined()
  })
})
