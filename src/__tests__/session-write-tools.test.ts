import { Option } from "functype"
import { beforeAll, describe, expect, it, vi } from "vitest"

type Tool = { readonly name: string; readonly execute: (args: Record<string, unknown>) => Promise<unknown> }

const { tools, client } = vi.hoisted(() => ({
  tools: new Map<string, Tool>(),
  client: { keyless: false, isSession: true, sessionWrites: false, checkAuthentication: () => Promise.resolve(true) },
}))

vi.mock("somamcp/node", async (original) => ({
  ...(await original<object>()),
  createServer: () => ({ addTool: (tool: Tool) => tools.set(tool.name, tool), start: () => Promise.resolve() }),
}))
vi.mock("../client/reddit-client", async (original) => ({
  ...(await original<object>()),
  getRedditClient: () => Option(client),
  initializeRedditClient: () => client,
}))

describe("write tools in a read-only session", () => {
  beforeAll(async () => {
    vi.stubEnv("REDDIT_AUTH_MODE", "session")
    vi.stubEnv("REDDIT_SESSION_COOKIE", "reddit_session=FAKEVALUE")
    // Session mode ignores these, so they must not turn its writes on.
    vi.stubEnv("REDDIT_USERNAME", "user")
    vi.stubEnv("REDDIT_PASSWORD", "pass")
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    await import("../index")
  })

  it.each([
    "create_post",
    "reply_to_post",
    "delete_post",
    "delete_comment",
    "edit_post",
    "edit_comment",
    "save_content",
    "unsave_content",
  ])("%s says how to turn writes on", async (name) => {
    const result = JSON.stringify(await tools.get(name)!.execute({}))
    expect(result).toContain('"isError":true')
    expect(result).toContain("REDDIT_SESSION_WRITES=on")
  })

  it("test_reddit_mcp_server reports read-only", async () => {
    expect(await tools.get("test_reddit_mcp_server")!.execute({})).toContain("Write Access: ✗ Read-only mode")
  })
})
