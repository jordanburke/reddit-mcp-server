import type { Either } from "functype"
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

  it("uses the same web bearer for search", async () => {
    const token = jwt({ sub: "t2_session", exp: Math.floor(Date.now() / 1000) + 3600 })
    mockFetch.mockResolvedValueOnce(minted(token))
    mockFetch.mockResolvedValueOnce(ok({ data: { children: [], after: null, before: null } }))

    const result = await new RedditClient(sessionConfig).searchReddit("cats")

    expect(result.isRight()).toBe(true)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    const [mintUrl, mintInit] = mockFetch.mock.calls[0]
    expect(mintUrl).toBe("https://accounts.reddit.com/api/access_token")
    expect(mintInit.headers.Authorization).toBe(`Basic ${Buffer.from("0R-WAMhuoo-MyQ:").toString("base64")}`)
    const [apiUrl, apiInit] = mockFetch.mock.calls[1]
    expect(apiUrl).toContain("https://oauth.reddit.com/search.json?")
    expect(apiInit.headers.Authorization).toBe(`Bearer ${token}`)
  })

  it("returns a 403 error without falling back to another host", async () => {
    const token = jwt({ sub: "t2_session", exp: Math.floor(Date.now() / 1000) + 3600 })
    mockFetch.mockResolvedValueOnce(minted(token))
    mockFetch.mockResolvedValueOnce({ ok: false, status: 403, statusText: "Forbidden" })

    const result = await new RedditClient(sessionConfig).getSubredditInfo("science")

    const error = result.fold(
      (e) => e,
      () => undefined,
    )
    expect(error?._tag).toBe("HttpError")
    expect(error?._tag === "HttpError" ? error.status : undefined).toBe(403)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(mockFetch.mock.calls.map((call) => call[0])).toEqual([
      "https://accounts.reddit.com/api/access_token",
      "https://oauth.reddit.com/r/science/about.json",
    ])
  })

  it("ignores the session cookie in auto mode and stays keyless", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: new Headers(),
      text: async () => JSON.stringify({ data: [subredditJson.data] }),
    })

    const client = new RedditClient({
      clientId: "",
      clientSecret: "",
      userAgent: "TestApp/1.0.0",
      authMode: "auto",
      sessionCookie: "reddit_session=abc; token_v2=xyz",
      retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 60000 },
    })
    const result = await client.getSubredditInfo("science")

    expect(result.isRight()).toBe(true)
    expect(client.isSession).toBe(false)
    expect(client.keyless).toBe(true)
    const [url] = mockFetch.mock.calls[0]
    expect(url).toContain("https://arctic-shift.photon-reddit.com/api/subreddits/search")
    expect(url).not.toContain("accounts.reddit.com")
  })

  it("resolves the session account from /api/v1/me even when REDDIT_USERNAME is set", async () => {
    const token = jwt({ sub: "t2_session", exp: Math.floor(Date.now() / 1000) + 3600 })
    mockFetch.mockResolvedValueOnce(minted(token))
    mockFetch.mockResolvedValueOnce(ok(meJson))
    mockFetch.mockResolvedValueOnce(ok({ data: { children: [], after: null, before: null } }))

    const result = await new RedditClient({ ...sessionConfig, username: "someoneelse" }).getMySaved()

    expect(result.isRight()).toBe(true)
    const urls = mockFetch.mock.calls.map((call) => call[0])
    expect(urls[1]).toBe("https://oauth.reddit.com/api/v1/me")
    expect(urls[2]).toContain("/user/sessionuser/saved.json")
    expect(urls.join(" ")).not.toContain("someoneelse")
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

  it.each([undefined, false])("refuses writes before any request when sessionWrites is %s", async (sessionWrites) => {
    const client = new RedditClient({ ...sessionConfig, sessionWrites, username: "user", password: "pass" })

    const results = [
      await client.saveContent("t3_abc"),
      await client.deletePost("abc"),
      await client.editComment("abc", "text"),
      await client.replyToPost("t3_abc", "text"),
      await client.createPost("test", "title", "text"),
    ]

    results.forEach((result) => {
      const message = (result as Either<Error, unknown>).fold(
        (error) => error.message,
        () => "succeeded",
      )
      expect(message).toContain("REDDIT_SESSION_WRITES=on")
    })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("allows writes without REDDIT_USERNAME and REDDIT_PASSWORD when sessionWrites is on", async () => {
    const token = jwt({ sub: "t2_session", exp: Math.floor(Date.now() / 1000) + 3600 })
    mockFetch.mockResolvedValueOnce(minted(token))
    mockFetch.mockResolvedValueOnce(ok({}))

    const result = await new RedditClient({ ...sessionConfig, sessionWrites: true }).saveContent("t3_abc")

    expect(result.isRight()).toBe(true)
    const [apiUrl, apiInit] = mockFetch.mock.calls[1]
    expect(apiUrl).toBe("https://oauth.reddit.com/api/save")
    expect(apiInit.method).toBe("POST")
    expect(apiInit.headers.Authorization).toBe(`Bearer ${token}`)
  })

  it.each([403, 429, 500])("getMySaved returns the real /api/v1/me %i error", async (status) => {
    const token = jwt({ sub: "t2_session", exp: Math.floor(Date.now() / 1000) + 3600 })
    mockFetch.mockResolvedValueOnce(minted(token))
    mockFetch.mockResolvedValueOnce({ ok: false, status, statusText: "Error" })

    const result = await new RedditClient(sessionConfig).getMySaved()

    const error = result.fold(
      (e) => e,
      () => undefined,
    )
    expect(error?._tag).toBe("HttpError")
    expect(error?._tag === "HttpError" ? error.status : undefined).toBe(status)
    expect(error?.message).toContain(`HTTP ${status}`)
    expect(error?.message).not.toContain("requires REDDIT_USERNAME")
  })

  it("getMyOverview returns the real /api/v1/me error", async () => {
    const token = jwt({ sub: "t2_session", exp: Math.floor(Date.now() / 1000) + 3600 })
    mockFetch.mockResolvedValueOnce(minted(token))
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: "Server Error" })

    const result = await new RedditClient(sessionConfig).getMyOverview()

    const error = result.fold(
      (e) => e,
      () => undefined,
    )
    expect(error?._tag).toBe("HttpError")
    expect(error?._tag === "HttpError" ? error.status : undefined).toBe(500)
  })

  it("getMySaved reports a signed-out cookie as the real error", async () => {
    mockFetch.mockResolvedValueOnce(minted(jwt({ sub: "loid_anonymous", exp: Math.floor(Date.now() / 1000) + 3600 })))

    const result = await new RedditClient(sessionConfig).getMySaved()

    const error = result.fold(
      (e) => e,
      () => undefined,
    )
    expect(error?.message).toContain("signed out")
    expect(error?.message).not.toContain("requires REDDIT_USERNAME")
  })

  it("reports a posted reply when the account lookup returns non-JSON", async () => {
    const token = jwt({ sub: "t2_session", exp: Math.floor(Date.now() / 1000) + 3600 })
    mockFetch.mockResolvedValueOnce(minted(token))
    mockFetch.mockResolvedValueOnce(
      ok({
        json: {
          data: {
            things: [
              {
                data: {
                  id: "c1",
                  subreddit: "test",
                  permalink: "/r/test/comments/x/c1",
                },
              },
            ],
          },
        },
      }),
    )
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => {
        throw new SyntaxError("Unexpected token < in JSON")
      },
    })

    const result = await new RedditClient({ ...sessionConfig, sessionWrites: true }).replyToPost("t1_parent", "hello")

    expect(result.isRight()).toBe(true)
    expect(result.orThrow().author).toBe("[unknown]")
  })

  it("reports a posted reply when the account lookup returns 500", async () => {
    const token = jwt({ sub: "t2_session", exp: Math.floor(Date.now() / 1000) + 3600 })
    mockFetch.mockResolvedValueOnce(minted(token))
    mockFetch.mockResolvedValueOnce(
      ok({
        json: {
          data: {
            things: [{ data: { id: "c2", subreddit: "test", permalink: "/r/test/comments/x/c2" } }],
          },
        },
      }),
    )
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500, statusText: "Server Error" })

    const result = await new RedditClient({ ...sessionConfig, sessionWrites: true }).replyToPost("t1_parent", "hello")

    expect(result.isRight()).toBe(true)
    expect(result.orThrow().author).toBe("[unknown]")
  })

  it("rejects a malformed cookie without calling fetch or repeating its value", async () => {
    const result = await new RedditClient({
      ...sessionConfig,
      sessionCookie: "reddit_session=secretvalue\n token_v2=xyz",
    }).getMySaved()

    expect(mockFetch).not.toHaveBeenCalled()
    const error = result.fold(
      (e) => e,
      () => undefined,
    )
    expect(error?.message).toContain("malformed")
    expect(error?.message).not.toContain("secretvalue")
    expect(error?.message).not.toContain("token_v2")
  })

  it("does not surface a raw fetch error that includes the cookie", async () => {
    mockFetch.mockRejectedValueOnce(new TypeError("invalid header value: reddit_session=secretvalue"))

    const result = await new RedditClient(sessionConfig).getMySaved()

    const error = result.fold(
      (e) => e,
      () => undefined,
    )
    expect(error?.message).toContain("could not reach accounts.reddit.com")
    expect(error?.message).not.toContain("secretvalue")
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
