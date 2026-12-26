import crypto from "node:crypto"

import { Option } from "functype"

import { readEnv } from "./env"

/** Who may call the HTTP transport. `token` is none only when the operator turned the token off. */
export type HttpAccess = {
  readonly token: Option<string>
  readonly allowedHosts: ReadonlyArray<string>
  readonly allowedOrigins: ReadonlyArray<string>
}

const LOOPBACK_HOSTS: ReadonlyArray<string> = ["localhost", "127.0.0.1", "[::1]"]

/** Hostname of a `Host` header or an allow-list entry: lower case, no port, IPv6 in brackets. */
function hostname(host: string): Option<string> {
  const url = `http://${host}`
  return URL.canParse(url) ? Option(new URL(url).hostname) : Option.none()
}

function readList(name: string, env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  return readEnv(name, env)
    .getOrElse(() => "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "")
}

/**
 * Read the HTTP access rules. A bearer token is required unless `HTTP_ALLOW_UNAUTHENTICATED=true`.
 *
 * `OAUTH_ENABLED=false` does not turn the token off: `.env.example` and the Docker examples shipped
 * that line up to 2.2.0, so honoring it would leave everyone who copied them open.
 */
export function readHttpAccess(env: NodeJS.ProcessEnv, generateToken: () => string): HttpAccess {
  const open = readEnv("HTTP_ALLOW_UNAUTHENTICATED", env).getOrElse(() => "false") === "true"
  return {
    token: open ? Option.none() : Option(readEnv("OAUTH_TOKEN", env).getOrElse(generateToken)),
    allowedHosts: readList("HTTP_ALLOWED_HOSTS", env).flatMap((host) =>
      hostname(host).fold<ReadonlyArray<string>>(
        () => [],
        (name) => [name],
      ),
    ),
    // Whole origins, compared exactly. "*" and anything else that isn't an origin is dropped.
    allowedOrigins: readList("HTTP_ALLOWED_ORIGINS", env).flatMap((origin) =>
      URL.canParse(origin) && new URL(origin).origin !== "null" ? [new URL(origin).origin] : [],
    ),
  }
}

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value).digest()
}

function checkToken(request: Request, token: string): Option<Response> {
  const header = request.headers.get("authorization") ?? ""
  if (!header.startsWith("Bearer ")) return Option(new Response(null, { status: 401 }))
  return crypto.timingSafeEqual(sha256(header.slice(7)), sha256(token))
    ? Option.none()
    : Option(new Response(null, { status: 403 }))
}

function hostAllowed(request: Request, access: HttpAccess): boolean {
  // With a token, the Host check is opt-in: it would break LAN names and reverse proxies, and a
  // rebinding page can't send the token anyway.
  if (access.token.isSome() && access.allowedHosts.length === 0) return true
  return hostname(request.headers.get("host") ?? "")
    .filter((name) => LOOPBACK_HOSTS.includes(name) || access.allowedHosts.includes(name))
    .isSome()
}

function originAllowed(request: Request, access: HttpAccess): boolean {
  if (access.token.isSome()) return true
  const origin = request.headers.get("origin")
  // Only browsers send Origin. A page on another local port is a different origin, so loopback gets no pass.
  return origin === null || access.allowedOrigins.includes(origin)
}

/** The response that refuses this request, or none when it may proceed. */
export function refuseRequest(request: Request, access: HttpAccess): Option<Response> {
  if (!hostAllowed(request, access) || !originAllowed(request, access)) {
    return Option(new Response(null, { status: 403 }))
  }
  return access.token.fold<Option<Response>>(
    // Without a token, /health/detail stays closed, as it was before 2.3.0.
    () =>
      new URL(request.url).pathname.startsWith("/health")
        ? Option(new Response(null, { status: 401 }))
        : Option.none<Response>(),
    (token) => checkToken(request, token),
  )
}
