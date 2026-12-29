import { Option, Right } from "functype"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

type Tool = { readonly name: string; readonly execute: (args: Record<string, unknown>) => Promise<string> }

const { tools, client } = vi.hoisted(() => ({ tools: new Map<string, Tool>(), client: { keyless: true } }))

vi.mock("somamcp/node", async (original) => ({
  ...(await original<object>()),
  createServer: () => ({ addTool: (tool: Tool) => tools.set(tool.name, tool), start: () => Promise.resolve() }),
  getRequestHeader: () => undefined,
}))
vi.mock("../client/reddit-client", () => ({
  getRedditClient: () => Option(client),
  initializeRedditClient: () => client,
  SESSION_READ_ONLY: "",
}))

const post = {
  id: "p1",
  title: "Title",
  author: "alice",
  subreddit: "test",
  score: 1,
  upvoteRatio: 1,
  numComments: 0,
  createdUtc: 1_700_000_000,
  over18: false,
  permalink: "/r/test/comments/p1/title/",
}
const comment = { ...post, body: "Hello", submissionTitle: "Title", edited: false, isSubmitter: false }

describe("post and comment times in tool output", () => {
  beforeAll(async () => {
    // Importing index.ts starts the server; anonymous mode skips its credential check.
    vi.stubEnv("REDDIT_AUTH_MODE", "anonymous")
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    Object.assign(client, {
      searchReddit: async () => Right({ items: [post] }),
      getUserPosts: async () => Right({ items: [post] }),
      getUserComments: async () => Right({ items: [comment] }),
      getPostComments: async () => Right({ post, comments: [], moreIds: [] }),
    })
    await import("../index")
  })

  afterAll(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it.each([
    ["search_reddit", { query: "x", type: "link" }],
    ["get_user_posts", { username: "alice" }],
    ["get_user_comments", { username: "alice" }],
    ["get_post_comments", { post_id: "p1", subreddit: "test" }],
  ])("%s labels them as UTC", async (name, args) => {
    expect(await tools.get(name)!.execute(args)).toContain("- Posted: 2023-11-14 22:13:20 UTC")
  })
})
