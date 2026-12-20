import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { RedditClientConfig } from "../../types"
import { RedditClient } from "../reddit-client"

const originalFetch = global.fetch
const mockFetch = vi.fn()

function jwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${encode({ alg: "none" })}.${encode(payload)}.sig`
}

function minted(token: string) {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => ({ access_token: token }),
  }
}

function ok(json: unknown) {
  return { ok: true, status: 200, statusText: "OK", json: async () => json }
}

const sessionConfig: RedditClientConfig = {
  clientId: "",
  clientSecret: "",
  userAgent: "Mozilla/5.0 Test Browser",
  authMode: "session",
  sessionCookie: "reddit_session=abc; token_v2=xyz",
  retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 60000 },
}

const subredditJson = {
  data: {
    display_name: "science",
    title: "Science",
    description: "",
    public_description: "",
    subscribers: 1,
    created_utc: 1,
    over18: false,
    subreddit_type: "public",
    url: "/r/science/",
  },
}

const meJson = {
  name: "sessionuser",
  id: "t2_session",
  comment_karma: 1,
  link_karma: 2,
  total_karma: 3,
  is_mod: false,
  is_gold: false,
  is_employee: false,
  created_utc: 1,
}

describe("RedditClient web session mode", () => {
  beforeEach(() => {
    mockFetch.mockReset()
    global.fetch = mockFetch
  })

  afterEach(() => {
    global.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it("mints a web bearer from the cookie and sends it to oauth.reddit.com", async () => {
    const token = jwt({ sub: "t2_session", exp: Math.floor(Date.now() / 1000) + 3600 })
    mockFetch.mockResolvedValueOnce(minted(token))
    mockFetch.mockResolvedValueOnce(ok(subredditJson))

    const result = await new RedditClient(sessionConfig).getSubredditInfo("science")

    expect(result.isRight()).toBe(true)
    const [mintUrl, mintInit] = mockFetch.mock.calls[0]
    expect(mintUrl).toBe("https://accounts.reddit.com/api/access_token")
    expect(mintInit.method).toBe("POST")
    expect(mintInit.headers.Authorization).toBe(`Basic ${Buffer.from("0R-WAMhuoo-MyQ:").toString("base64")}`)
    expect(mintInit.headers.Cookie).toBe("reddit_session=abc; token_v2=xyz")
    expect(JSON.parse(mintInit.body as string)).toEqual({ scopes: ["*"] })

    const [apiUrl, apiInit] = mockFetch.mock.calls[1]
    expect(apiUrl).toBe("https://oauth.reddit.com/r/science/about.json")
    expect(apiInit.headers.Authorization).toBe(`Bearer ${token}`)
  })

  it("uses the Android-app bearer for search", async () => {
    const token = jwt({ sub: "t2_session", exp: Math.floor(Date.now() / 1000) + 3600 })
    mockFetch.mockResolvedValueOnce(minted(token))
    mockFetch.mockResolvedValueOnce(ok({ data: { children: [], after: null, before: null } }))

    const result = await new RedditClient(sessionConfig).searchReddit("cats")

    expect(result.isRight()).toBe(true)
    const [mintUrl, mintInit] = mockFetch.mock.calls[0]
    expect(mintUrl).toBe("https://accounts.reddit.com/api/access_token")
    expect(mintInit.headers.Authorization).toBe(`Basic ${Buffer.from("ohXpoqrZYub1kg:").toString("base64")}`)
    const [apiUrl, apiInit] = mockFetch.mock.calls[1]
    expect(apiUrl).toContain("https://oauth.reddit.com/search.json?")
    expect(apiInit.headers.Authorization).toBe(`Bearer ${token}`)
  })

  it("falls back to www.reddit.com with the cookie when oauth answers 403", async () => {
    const token = jwt({ sub: "t2_session", exp: Math.floor(Date.now() / 1000) + 3600 })
    mockFetch.mockResolvedValueOnce(minted(token))
    mockFetch.mockResolvedValueOnce({ ok: false, status: 403, statusText: "Forbidden" })
    mockFetch.mockResolvedValueOnce(ok(subredditJson))

    const result = await new RedditClient(sessionConfig).getSubredditInfo("science")

    expect(result.isRight()).toBe(true)
    const [fallbackUrl, fallbackInit] = mockFetch.mock.calls[2]
    expect(fallbackUrl).toBe("https://www.reddit.com/r/science/about.json")
    expect(fallbackInit.headers.Cookie).toBe("reddit_session=abc; token_v2=xyz")
    expect(fallbackInit.headers.Authorization).toBeUndefined()
  })

  it("rejects a signed-out session cookie", async () => {
    mockFetch.mockResolvedValueOnce(minted(jwt({ sub: "loid_anonymous", exp: Math.floor(Date.now() / 1000) + 3600 })))

    const result = await new RedditClient(sessionConfig).getSubredditInfo("science")

    expect(result.isLeft()).toBe(true)
    if (result.isLeft()) {
      expect(result.value.message).toContain("signed out")
    }
  })

  it("reads the account with getMe without REDDIT_USERNAME", async () => {
    const token = jwt({ sub: "t2_session", exp: Math.floor(Date.now() / 1000) + 3600 })
    mockFetch.mockResolvedValueOnce(minted(token))
    mockFetch.mockResolvedValueOnce(ok(meJson))

    const result = await new RedditClient(sessionConfig).getMe()

    expect(result.isRight()).toBe(true)
    if (result.isRight()) {
      expect(result.value.name).toBe("sessionuser")
    }
  })

  it("allows writes without REDDIT_USERNAME and REDDIT_PASSWORD", async () => {
    const token = jwt({ sub: "t2_session", exp: Math.floor(Date.now() / 1000) + 3600 })
    mockFetch.mockResolvedValueOnce(minted(token))
    mockFetch.mockResolvedValueOnce(ok({}))

    const result = await new RedditClient(sessionConfig).saveContent("t3_abc")

    expect(result.isRight()).toBe(true)
    const [apiUrl, apiInit] = mockFetch.mock.calls[1]
    expect(apiUrl).toBe("https://oauth.reddit.com/api/save")
    expect(apiInit.method).toBe("POST")
    expect(apiInit.headers.Authorization).toBe(`Bearer ${token}`)
  })

  it("remints the bearer after a 401 and retries once", async () => {
    const first = jwt({ sub: "t2_session", exp: Math.floor(Date.now() / 1000) + 3600 })
    const second = jwt({ sub: "t2_session", exp: Math.floor(Date.now() / 1000) + 3600, n: 2 })
    mockFetch.mockResolvedValueOnce(minted(first))
    mockFetch.mockResolvedValueOnce({ ok: false, status: 401, statusText: "Unauthorized" })
    mockFetch.mockResolvedValueOnce(minted(second))
    mockFetch.mockResolvedValueOnce(ok(subredditJson))

    const result = await new RedditClient(sessionConfig).getSubredditInfo("science")

    expect(result.isRight()).toBe(true)
    expect(mockFetch).toHaveBeenCalledTimes(4)
    const [retryUrl, retryInit] = mockFetch.mock.calls[3]
    expect(retryUrl).toBe("https://oauth.reddit.com/r/science/about.json")
    expect(retryInit.headers.Authorization).toBe(`Bearer ${second}`)
  })
})
