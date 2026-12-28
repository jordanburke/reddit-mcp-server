import { describe, expect, it } from "vitest"

import { hasUserCredentials, parseSessionCookie, readArchiveMaxRetries, readEnv } from "../env"

describe("readEnv", () => {
  it("returns a set value as written", () => {
    expect(readEnv("TOKEN", { TOKEN: "abc" }).orUndefined()).toBe("abc")
  })

  it("keeps surrounding spaces in a non-blank value", () => {
    expect(readEnv("PASSWORD", { PASSWORD: " pass word " }).orUndefined()).toBe(" pass word ")
  })

  it.each([
    ["missing", {}],
    ["empty, as dotenv parses `KEY=`", { TOKEN: "" }],
    ["whitespace only", { TOKEN: "   " }],
    ["an unfilled Claude Desktop placeholder", { TOKEN: "${user_config.reddit_safe_mode}" }],
  ])("treats a %s value as unset", (_label, env: NodeJS.ProcessEnv) => {
    expect(readEnv("TOKEN", env).isNone()).toBe(true)
  })

  it("keeps a value that only contains a placeholder-like string", () => {
    expect(readEnv("PASSWORD", { PASSWORD: "a${user_config.x}" }).orUndefined()).toBe("a${user_config.x}")
  })

  it("falls back to a default for an empty value", () => {
    expect(readEnv("PORT", { PORT: "" }).getOrElse(() => "3000")).toBe("3000")
  })
})

describe("readArchiveMaxRetries", () => {
  it.each([
    ["unset", {}, 1],
    ["blank", { REDDIT_ARCHIVE_MAX_RETRIES: "" }, 1],
    ["not a number", { REDDIT_ARCHIVE_MAX_RETRIES: "lots" }, 1],
    ["negative", { REDDIT_ARCHIVE_MAX_RETRIES: "-1" }, 1],
    ["0, which disables retries", { REDDIT_ARCHIVE_MAX_RETRIES: "0" }, 0],
    ["2", { REDDIT_ARCHIVE_MAX_RETRIES: "2" }, 2],
    ["fractional", { REDDIT_ARCHIVE_MAX_RETRIES: "1.9" }, 1],
    ["over the limit", { REDDIT_ARCHIVE_MAX_RETRIES: "6" }, 2],
  ])("when %s", (_label, env: NodeJS.ProcessEnv, expected) => {
    expect(readArchiveMaxRetries(env)).toBe(expected)
  })
})

describe("parseSessionCookie", () => {
  it("accepts a copied Cookie header and strips the prefix", () => {
    expect(parseSessionCookie("Cookie: reddit_session=abc; token_v2=xyz").orThrow()).toBe(
      "reddit_session=abc; token_v2=xyz",
    )
  })

  it.each([
    ["a line break", "reddit_session=abc\n token_v2=xyz"],
    ["a carriage return", "reddit_session=abc\r\ntoken_v2=xyz"],
  ])("rejects %s without repeating the value", (_label, raw) => {
    const error = parseSessionCookie(raw).fold(
      (message) => message,
      () => "ok",
    )
    expect(error).toContain("malformed")
    expect(error).not.toContain("abc")
    expect(error).not.toContain("token_v2")
  })

  it("rejects a character a header can't carry, without repeating the value", () => {
    const error = parseSessionCookie("reddit_session=abc\u2026").fold(
      (message) => message,
      () => "",
    )
    expect(error).toContain("malformed")
    expect(error).not.toContain("abc")
  })

  it("rejects a cookie without reddit_session", () => {
    expect(parseSessionCookie("token_v2=xyz").isLeft()).toBe(true)
  })

  it("rejects an empty cookie", () => {
    expect(parseSessionCookie("   ").isLeft()).toBe(true)
  })
})

describe("hasUserCredentials", () => {
  it("is true when both are set", () => {
    expect(hasUserCredentials({ REDDIT_USERNAME: "me", REDDIT_PASSWORD: "pw" })).toBe(true)
  })

  it.each([
    ["no password", { REDDIT_USERNAME: "me" }],
    ["an empty password", { REDDIT_USERNAME: "me", REDDIT_PASSWORD: "" }],
    ["an empty username", { REDDIT_USERNAME: "", REDDIT_PASSWORD: "pw" }],
    ["both empty, as in a copied .env.example", { REDDIT_USERNAME: "", REDDIT_PASSWORD: "" }],
  ])("is false with %s", (_label, env: NodeJS.ProcessEnv) => {
    expect(hasUserCredentials(env)).toBe(false)
  })
})
