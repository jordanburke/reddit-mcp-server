import { Option } from "functype"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { events } = vi.hoisted(() => ({ events: [] as Array<string> }))

vi.mock("somamcp/node", async (original) => ({
  ...(await original<object>()),
  createServer: () => ({ addTool: () => undefined, start: () => Promise.resolve() }),
}))
vi.mock("../client/reddit-client", () => {
  const client = {
    keyless: false,
    isSession: true,
    checkAuthentication: () => {
      events.push("contacted Reddit")
      return Promise.resolve(true)
    },
  }
  return { getRedditClient: () => Option(client), initializeRedditClient: () => client, SESSION_READ_ONLY: "" }
})

const RISK = "USE AT YOUR OWN RISK"

async function start(env: Record<string, string>): Promise<void> {
  Object.entries(env).forEach(([key, value]) => vi.stubEnv(key, value))
  await import("../index")
  await vi.waitFor(() => expect(events.join("\n")).toContain("Safe mode"))
}

describe("session mode startup", () => {
  beforeEach(() => {
    events.length = 0
    vi.resetModules()
    vi.stubEnv("REDDIT_SESSION_COOKIE", "")
    vi.stubEnv("REDDIT_SESSION_COOKIE_FILE", "")
    vi.spyOn(console, "error").mockImplementation((line: string) => void events.push(line))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it("prints the account-ban warning before contacting Reddit, and never the cookie", async () => {
    await start({ REDDIT_AUTH_MODE: "session", REDDIT_SESSION_COOKIE: "reddit_session=FAKEVALUE" })

    const warning = events.findIndex((line) => line.includes(RISK) && line.includes("permanently ban your account"))
    expect(warning).toBeGreaterThan(-1)
    expect(events.indexOf("contacted Reddit")).toBeGreaterThan(warning)
    expect(events.join("\n")).not.toContain("FAKEVALUE")
  })

  it.each([
    [{}, "Read-only mode"],
    [{ REDDIT_SESSION_WRITES: "on" }, "Write operations enabled"],
  ])("reports write access with %o, and never names REDDIT_USERNAME's account", async (env, expected) => {
    await start({
      REDDIT_AUTH_MODE: "session",
      REDDIT_SESSION_COOKIE: "reddit_session=FAKEVALUE",
      REDDIT_USERNAME: "someoneelse",
      REDDIT_PASSWORD: "pass",
      ...env,
    })

    expect(events.join("\n")).toContain(expected)
    expect(events.join("\n")).not.toContain("User credentials set for")
  })

  it("starts in anonymous mode without reading an unreadable cookie file", async () => {
    await start({ REDDIT_AUTH_MODE: "anonymous", REDDIT_SESSION_COOKIE_FILE: "/nonexistent/cookie" })

    const output = events.join("\n")
    expect(output).toContain("The session cookie is ignored unless REDDIT_AUTH_MODE=session")
    expect(output).not.toContain("Could not read")
    expect(output).not.toContain(RISK)
  })
})
