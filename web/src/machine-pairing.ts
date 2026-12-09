import { App } from "@capacitor/app"
import { Capacitor, CapacitorHttp, registerPlugin, type PluginListenerHandle } from "@capacitor/core"
import { machineBaseUrl, normalizeServerConfig } from "./serverConfig.ts"
import type { WorkspaceMachine } from "./workspaceMachines.ts"

export type MachinePairingActivation = {
  endpoint: string
  token: string
  expiresAt: number
}

/** One scan-ready candidate address of the granting daemon. */
export type MachinePairingGrantLink = {
  endpoint: string
  uri: string
}

/**
 * The daemon's answer to an authenticated grant request: the one-time URIs a QR can be rendered
 * from, when they stop working, and whether this daemon can be reached from another device at all.
 * It never contains credentials; those still only travel through the claim response.
 */
export type MachinePairingGrant = {
  expiresAt: number
  loopbackOnly: boolean
  links: MachinePairingGrantLink[]
}

/** Whether the outstanding grant is still pending, has been claimed, or has expired unclaimed. */
export type MachinePairingGrantStatus = {
  expiresAt: number
  claimed: boolean
  expired: boolean
}

type PairingClaimResponse = {
  version: 1
  machine: { id: string; name: string }
  credentials: { username: string; password: string }
}

type PairingScannerResult = {
  value?: string
  cancelled?: boolean
}

type PairingScannerPlugin = {
  scan(): Promise<PairingScannerResult>
}

const PairingScanner = registerPlugin<PairingScannerPlugin>("PairingScanner")
const MAX_TOKEN_LENGTH = 256
const TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/

function cleanText(value: unknown, max = 512): string | null {
  if (typeof value !== "string") return null
  const normalized = value.trim()
  if (!normalized || normalized.length > max || /[\u0000-\u001f\u007f]/.test(normalized)) return null
  return normalized
}

function normalizedPairingEndpoint(value: string): string | null {
  let endpoint: URL
  try { endpoint = new URL(value) } catch { return null }
  if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") return null
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return null
  if (endpoint.pathname !== "/" && endpoint.pathname !== "") return null
  if (!endpoint.hostname || !endpoint.port) return null
  const port = Number(endpoint.port)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null
  return `${endpoint.protocol}//${endpoint.hostname}:${port}`
}

/** `harnessremote:` is a non-special scheme. Android System WebView before M130 parsed those as
 * opaque paths, so `harnessremote://pair` reports hostname "" and pathname "//pair" instead of the
 * host the URL Standard assigns it. Reading the authority back out of the path keeps pairing
 * working on those devices, where the host check is the only part that differs. */
function pairingAuthority(parsed: URL): string {
  if (parsed.hostname) return parsed.hostname
  const legacy = /^\/\/([^/?#]+)/.exec(parsed.pathname)
  return legacy?.[1] ?? ""
}

/** Accept only the private URI emitted by the HR3 machine daemon startup pairing grant. Expiry is
 * checked during claim so opening an old QR produces an explicit user-visible error rather than a no-op. */
export function parseMachinePairingActivation(url: string): MachinePairingActivation | null {
  let parsed: URL
  try { parsed = new URL(url) } catch { return null }
  if (parsed.protocol !== "harnessremote:" || pairingAuthority(parsed) !== "pair") return null

  const endpointRaw = parsed.searchParams.get("endpoint")
  const token = cleanText(parsed.searchParams.get("token"), MAX_TOKEN_LENGTH)
  const expiresAt = Number(parsed.searchParams.get("expires"))
  const endpoint = endpointRaw ? normalizedPairingEndpoint(endpointRaw) : null
  if (!endpoint || !token || !TOKEN_PATTERN.test(token)) return null
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return null
  return { endpoint, token, expiresAt }
}

/** Open the native Android QR scanner and accept only an HR3 one-time pairing URI. The native
 * scanner supplies the camera surface; the WebView receives only the resulting string. */
export async function scanAndroidMachinePairing(
  options: {
    scan?: () => Promise<PairingScannerResult>
    platform?: string
  } = {}
): Promise<MachinePairingActivation | null> {
  const platform = options.platform ?? Capacitor.getPlatform()
  if (platform !== "android") throw new Error("QR pairing scan is available on Android.")
  const result = await (options.scan ?? (() => PairingScanner.scan()))()
  if (result.cancelled) return null
  const value = cleanText(result.value, 4_096)
  if (!value) throw new Error("The QR scanner did not return a pairing code.")
  const activation = parseMachinePairingActivation(value)
  if (!activation) throw new Error("This QR code is not a valid Harness Remote machine pairing code.")
  return activation
}

function bodyObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>
  if (typeof value !== "string") return null
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

function claimPayload(value: unknown): PairingClaimResponse | null {
  const body = bodyObject(value)
  const machine = bodyObject(body?.machine)
  const credentials = bodyObject(body?.credentials)
  const id = cleanText(machine?.id)
  const name = cleanText(machine?.name)
  const username = typeof credentials?.username === "string" ? credentials.username : null
  const password = typeof credentials?.password === "string" ? credentials.password : null
  if (body?.version !== 1 || !id || !name || username === null || password === null) return null
  return { version: 1, machine: { id, name }, credentials: { username, password } }
}

function errorDetail(value: unknown, fallback: string): string {
  const body = bodyObject(value)
  const detail = cleanText(body?.error, 1_000)
  return detail || fallback
}

function workspaceMachine(endpoint: string, payload: PairingClaimResponse): WorkspaceMachine {
  const url = new URL(endpoint)
  const port = Number(url.port)
  // Preserve explicit https; plain HTTP host spelling matches the existing manual Add Machine flow.
  const host = url.protocol === "https:" ? `https://${url.hostname}` : url.hostname
  const config = normalizeServerConfig({
    backend: "opencode",
    host,
    port,
    username: payload.credentials.username,
    password: payload.credentials.password
  })
  if (!config) throw new Error("The paired machine returned an invalid endpoint.")
  return {
    id: payload.machine.id,
    name: payload.machine.name,
    config: { ...config, backend: "opencode", agentId: undefined }
  }
}

type NativePairingRequest = typeof CapacitorHttp.request

/** The phone never reached the computer: the request failed below HTTP. This, not the computer, is
 *  the only side that can observe a firewall, a different network or Wi-Fi client isolation. */
export class PairingUnreachableError extends Error {
  readonly endpoint: string
  constructor(endpoint: string, cause?: unknown) {
    super(`Could not reach ${endpoint}.`)
    this.name = "PairingUnreachableError"
    this.endpoint = endpoint
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause
  }
}

export async function claimMachinePairing(
  activation: MachinePairingActivation,
  options: { nativeRequest?: NativePairingRequest; fetchImpl?: typeof fetch; native?: boolean } = {}
): Promise<WorkspaceMachine> {
  if (Date.now() >= activation.expiresAt) throw new Error("This pairing link has expired.")
  const target = `${activation.endpoint}/v1/pairing/claim`
  const native = options.native ?? Capacitor.isNativePlatform()

  if (native) {
    const request = options.nativeRequest ?? CapacitorHttp.request.bind(CapacitorHttp)
    let response
    try {
      response = await request({
        url: target,
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        data: { token: activation.token },
        connectTimeout: 10_000,
        readTimeout: 10_000
      })
    } catch (error) {
      throw new PairingUnreachableError(activation.endpoint, error)
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(errorDetail(response.data, `Pairing failed with HTTP ${response.status}.`))
    }
    const payload = claimPayload(response.data)
    if (!payload) throw new Error("The machine returned an invalid pairing response.")
    return workspaceMachine(activation.endpoint, payload)
  }

  const fetchImpl = options.fetchImpl ?? fetch
  let response: Response
  try {
    response = await fetchImpl(target, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ token: activation.token })
    })
  } catch (error) {
    throw new PairingUnreachableError(activation.endpoint, error)
  }
  let body: unknown = null
  try { body = await response.json() } catch { /* handled below */ }
  if (!response.ok) throw new Error(errorDetail(body, `Pairing failed with HTTP ${response.status}.`))
  const payload = claimPayload(body)
  if (!payload) throw new Error("The machine returned an invalid pairing response.")
  return workspaceMachine(activation.endpoint, payload)
}

function machinePairingGrantLink(value: unknown): MachinePairingGrantLink | null {
  const link = bodyObject(value)
  const endpoint = typeof link?.endpoint === "string" ? normalizedPairingEndpoint(link.endpoint) : null
  const uri = cleanText(link?.uri, 4_096)
  if (!endpoint || !uri) return null
  // The URI is the authority; the endpoint exists so the picker can label it. A link whose parts
  // disagree would render a QR for a different address than the one the user selected.
  const activation = parseMachinePairingActivation(uri)
  if (!activation || activation.endpoint !== endpoint) return null
  return { endpoint, uri }
}

export function parseMachinePairingGrant(value: unknown): MachinePairingGrant | null {
  const body = bodyObject(value)
  if (body?.version !== 1 || typeof body.loopbackOnly !== "boolean" || !Array.isArray(body.links)) return null
  const expiresAt = Number(body.expiresAt)
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return null
  const links = body.links.map(machinePairingGrantLink)
  if (links.some((link) => link === null)) return null
  return { expiresAt, loopbackOnly: body.loopbackOnly, links: links as MachinePairingGrantLink[] }
}

export function parseMachinePairingGrantStatus(value: unknown): MachinePairingGrantStatus | null {
  const body = bodyObject(value)
  if (body?.version !== 1 || typeof body.claimed !== "boolean" || typeof body.expired !== "boolean") return null
  const expiresAt = Number(body.expiresAt)
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return null
  return { expiresAt, claimed: body.claimed, expired: body.expired }
}

function endpointIdentity(machine: WorkspaceMachine): string {
  return machineBaseUrl(machine.config).toLowerCase()
}

/** Re-pairing the same endpoint updates credentials in place instead of duplicating the machine and
 * breaking local keys. Only the endpoint identifies a saved machine: the id is whatever the claimed
 * server reports, so matching on it would let any server take over another saved machine. */
export function upsertPairedMachine(machines: WorkspaceMachine[], paired: WorkspaceMachine): WorkspaceMachine[] {
  const endpoint = endpointIdentity(paired)
  const index = machines.findIndex((machine) => endpointIdentity(machine) === endpoint)
  if (index < 0) {
    const id = machines.some((machine) => machine.id === paired.id)
      ? globalThis.crypto?.randomUUID?.() ?? `machine-${Date.now()}-${Math.random().toString(36).slice(2)}`
      : paired.id
    return [...machines, { ...paired, id }]
  }
  const current = machines[index]
  const next = [...machines]
  next[index] = { ...paired, id: current.id }
  return next
}

/** The saved address a pairing left alone because only the server-reported id matched it: the same
 * computer at an older address, or another server claiming its id. Only the user can tell which. */
export function pairedMachineSavedElsewhere(machines: WorkspaceMachine[], paired: WorkspaceMachine): string | undefined {
  const endpoint = endpointIdentity(paired)
  if (machines.some((machine) => endpointIdentity(machine) === endpoint)) return undefined
  const saved = machines.find((machine) => machine.id === paired.id)
  return saved ? machineBaseUrl(saved.config) : undefined
}

/** Capacitor receives both warm appUrlOpen activations and cold launch URLs. Duplicate delivery is
 * intentionally left to the claim coordinator: a failed network attempt must remain retryable with
 * the same still-valid one-time token. */
export function subscribeAndroidMachinePairing(
  onActivation: (activation: MachinePairingActivation) => void
): () => void {
  if (Capacitor.getPlatform() !== "android") return () => undefined
  let closed = false
  let handle: PluginListenerHandle | undefined
  const emit = (url: string | undefined) => {
    if (closed || !url) return
    const activation = parseMachinePairingActivation(url)
    if (activation) onActivation(activation)
  }

  void App.addListener("appUrlOpen", ({ url }) => emit(url)).then((created) => {
    if (closed) void created.remove()
    else handle = created
  })
  void App.getLaunchUrl().then((launch) => emit(launch?.url)).catch(() => undefined)

  return () => {
    if (closed) return
    closed = true
    if (handle) void handle.remove()
  }
}
