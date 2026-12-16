import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { copyFile, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { baseUrl } from "../src/serverConfig.js"
import { BACKEND_KINDS, type BackendKind } from "../src/types.js"
import type { DesktopProfile } from "./ipc-contract.js"

const BACKENDS: readonly BackendKind[] = BACKEND_KINDS
const MAX_PROFILE_COUNT = 100
const MAX_PROFILE_ID_LENGTH = 128
const MAX_HOST_LENGTH = 2048
const MAX_CREDENTIAL_LENGTH = 4096
const MAX_AGENT_ID_LENGTH = 128

/**
 * Seals the profile file at rest. `encrypt` returns null when the machine has no secure storage; the
 * file then stays plaintext (0600), which is what every release before this one did.
 */
export type SecretCodec = {
  encrypt(text: string): string | null
  decrypt(text: string): string
}

const ENCRYPTED_PREFIX = "enc1:"

/** The file is sealed but cannot be opened now (keyring denied, locked or switched). */
class UnreadableProfilesError extends Error {}

/** Exact host string (case-insensitive), port and username: the only match a saved password may follow. */
function sameEndpoint(profile: DesktopProfile, host: string, port: unknown, username: unknown): boolean {
  return profile.host.toLowerCase() === host && profile.port === port && profile.username === username
}

export class DesktopProfileError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DesktopProfileError"
  }
}

function isBackend(value: unknown): value is BackendKind {
  return typeof value === "string" && BACKENDS.includes(value as BackendKind)
}

function hasControlCharacters(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value)
}
function validateHost(host: unknown): string {
  if (typeof host !== "string") throw new DesktopProfileError("Profile host must be text")
  const value = host.trim()
  if (!value || value.length > MAX_HOST_LENGTH || hasControlCharacters(value) || value.includes("\\")) {
    throw new DesktopProfileError("Profile host is invalid")
  }
  const scheme = value.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1].toLowerCase()
  if (scheme && scheme !== "http" && scheme !== "https") throw new DesktopProfileError("Profile protocol is unsupported")
  const candidate = scheme ? value : `http://${value}`
  let url: URL
  try {
    url = new URL(candidate)
  } catch {
    throw new DesktopProfileError("Profile host is invalid")
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new DesktopProfileError("Profile protocol is unsupported")
  if (!url.hostname || url.username || url.password || url.hash || url.search || (url.pathname !== "/" && url.pathname !== "")) {
    throw new DesktopProfileError("Profile host is invalid")
  }
  if (url.port) throw new DesktopProfileError("Profile host must not include a port")
  return value
}

/**
 * The id becomes a path segment, so it is held to what the daemon itself accepts for an agent name
 * rather than merely being escaped: anything with a separator or an encodable character in it would
 * be a way to aim a profile at a path other than the agent the user picked.
 */
function validateAgentID(value: unknown): string | undefined {
  if (typeof value !== "string") throw new DesktopProfileError("Profile agent is invalid")
  const agentID = value.trim()
  if (!agentID) return undefined
  if (agentID.length > MAX_AGENT_ID_LENGTH || !/^[A-Za-z0-9._-]+$/.test(agentID)) {
    throw new DesktopProfileError("Profile agent is invalid")
  }
  return agentID
}

export function validateDesktopProfile(value: unknown): DesktopProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DesktopProfileError("Profile is invalid")
  const candidate = value as Partial<DesktopProfile>
  if (typeof candidate.id !== "string") throw new DesktopProfileError("Profile ID is invalid")
  const id = candidate.id.trim()
  if (!id || id.length > MAX_PROFILE_ID_LENGTH || hasControlCharacters(id)) throw new DesktopProfileError("Profile ID is invalid")
  if (!isBackend(candidate.backend)) throw new DesktopProfileError("Profile backend is invalid")
  const host = validateHost(candidate.host)
  const port = candidate.port
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) throw new DesktopProfileError("Profile port is invalid")
  if (typeof candidate.username !== "string" || typeof candidate.password !== "string") {
    throw new DesktopProfileError("Profile credentials are invalid")
  }
  if (candidate.username.length > MAX_CREDENTIAL_LENGTH || candidate.password.length > MAX_CREDENTIAL_LENGTH || hasControlCharacters(candidate.username) || hasControlCharacters(candidate.password)) {
    throw new DesktopProfileError("Profile credentials are invalid")
  }
  // A daemon-backed profile is only distinguishable from every other agent on the same machine by
  // its agent id: it is what puts /v1/agents/<id> in front of the path and what the event stream is
  // scoped by. Dropping it here left main holding a machine-root target for every profile, so the
  // desktop app sent all of them to the daemon's primary agent and each server showed that one
  // agent's sessions. The renderer already carries the field; main has to keep it to route at all.
  const agentId = candidate.agentId === undefined ? undefined : validateAgentID(candidate.agentId)
  const profile = {
    id,
    backend: candidate.backend,
    host,
    port,
    username: candidate.username,
    password: candidate.password,
    ...(agentId ? { agentId } : {})
  }
  try {
    new URL(baseUrl(profile))
  } catch {
    throw new DesktopProfileError("Profile target is invalid")
  }
  return profile
}

export function validateDesktopProfiles(value: unknown): DesktopProfile[] {
  if (!Array.isArray(value)) throw new DesktopProfileError("Profiles must be an array")
  if (value.length > MAX_PROFILE_COUNT) throw new DesktopProfileError("Too many profiles")
  const profiles: DesktopProfile[] = []
  const ids = new Set<string>()
  for (const candidate of value) {
    const profile = validateDesktopProfile(candidate)
    if (ids.has(profile.id)) throw new DesktopProfileError("Profile IDs must be unique")
    ids.add(profile.id)
    profiles.push(profile)
  }
  return profiles
}

export type ProfileRegistryChange = {
  revision: number
  acceptedProfileIDs: string[]
  changedProfileIDs: string[]
  removedProfileIDs: string[]
  unchangedProfileIDs: string[]
}

function sameProfile(left: DesktopProfile, right: DesktopProfile): boolean {
  return left.id === right.id
    && left.backend === right.backend
    && left.host === right.host
    && left.port === right.port
    && left.username === right.username
    && left.password === right.password
    && left.agentId === right.agentId
}

/** Main-owned allowlist. Renderer profile mutation represents user-approved Settings state. */
export class ProfileRegistry {
  private profiles = new Map<string, DesktopProfile>()
  // Runtime profiles are deliberately process-local. The desktop-owned daemon credential is
  // persisted separately in embedded-daemon-auth.json so phone pairing survives a restart; it must
  // never be serialized into desktop-profiles.json.
  private runtimeProfiles = new Map<string, DesktopProfile>()
  private nextRevision = 0
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(private readonly filePath: string, private readonly codec?: SecretCodec, private readonly warn: (message: string) => void = () => {}) {}

  /** Sealed copies of files that could not be opened, newest first (`.unreadable-<ms>` sorts by time). */
  private async unreadableCopies(): Promise<string[]> {
    const directory = dirname(this.filePath)
    const prefix = `${basename(this.filePath)}.unreadable`
    const names = await readdir(directory).catch(() => [] as string[])
    return names.filter((name) => name.startsWith(prefix)).sort().reverse().map((name) => join(directory, name))
  }

  /**
   * The renderer holds no passwords, so its next sync overwrites an unreadable file: keep a sealed copy
   * for a launch whose keyring can open it. Every distinct file is kept (a keyring that flips between
   * backends seals each session's passwords with a different key); a repeat of one already kept is not.
   */
  private async keepUnreadable(raw: string): Promise<void> {
    for (const copy of await this.unreadableCopies()) {
      if ((await readFile(copy, "utf8").catch(() => "")).trim() === raw) return
    }
    // The millisecond prefix keeps names in time order; the suffix keeps two copies in one ms apart.
    const copy = `${this.filePath}.unreadable-${Date.now()}-${randomUUID().slice(0, 8)}`
    await copyFile(this.filePath, copy, constants.COPYFILE_EXCL).then(
      () => this.warn(`saved machine passwords could not be decrypted; kept a sealed copy at ${copy}`),
      (error: unknown) => this.warn(`saved machine passwords could not be decrypted, and keeping a sealed copy failed: ${error instanceof Error ? error.message : String(error)}`)
    )
  }

  private decode(raw: string): DesktopProfile[] {
    let json = raw
    if (raw.startsWith(ENCRYPTED_PREFIX)) {
      try {
        if (!this.codec) throw new Error("no secure storage")
        json = this.codec.decrypt(raw.slice(ENCRYPTED_PREFIX.length))
      } catch {
        throw new UnreadableProfilesError()
      }
    }
    return validateDesktopProfiles(JSON.parse(json))
  }

  private serialize(profiles: DesktopProfile[]): string {
    const json = JSON.stringify(profiles)
    const encrypted = this.codec?.encrypt(json)
    return `${encrypted ? ENCRYPTED_PREFIX + encrypted : json}\n`
  }

  async load(): Promise<void> {
    let raw = ""
    let profiles: DesktopProfile[]
    try {
      raw = (await readFile(this.filePath, "utf8")).trim()
      profiles = this.decode(raw)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      this.profiles.clear()
      if (error instanceof UnreadableProfilesError) await this.keepUnreadable(raw)
      return
    }
    const recovered = await this.recoverUnreadable(profiles)
    this.profiles = new Map(profiles.map((profile) => [profile.id, profile]))
    try {
      const sealed = this.serialize(profiles)
      // Seal a plaintext file written by an earlier release now, not at the next edit.
      if (recovered.length || (!raw.startsWith(ENCRYPTED_PREFIX) && sealed.startsWith(ENCRYPTED_PREFIX))) await this.writeAtomic(sealed, 0)
      for (const copy of recovered) await rm(copy, { force: true })
    } catch {
      // Profiles are loaded; the copy on disk is rewritten at the next edit.
    }
  }

  /**
   * Give back passwords that a launch with an unreadable file blanked, from every kept copy this keyring
   * opens, newest first. Only the same profile at the same endpoint inherits; the renderer cannot clear
   * a saved password for an unchanged endpoint (blank means keep), so a blank here is always the sync's.
   * Returns the copies that opened, which are spent once the result is written.
   */
  private async recoverUnreadable(profiles: DesktopProfile[]): Promise<string[]> {
    const opened: string[] = []
    for (const copy of await this.unreadableCopies()) {
      let previous: DesktopProfile[]
      try {
        previous = this.decode((await readFile(copy, "utf8")).trim())
      } catch {
        continue
      }
      opened.push(copy)
      const byID = new Map(previous.map((profile) => [profile.id, profile]))
      profiles.forEach((profile, index) => {
        const old = byID.get(profile.id)
        if (!profile.password && old?.password && sameEndpoint(old, profile.host.toLowerCase(), profile.port, profile.username)) {
          profiles[index] = { ...profile, password: old.password }
        }
      })
    }
    return opened
  }

  private async writeAtomic(content: string, revision: number): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true })
    const temporaryPath = `${this.filePath}.${process.pid}.${revision}.tmp`
    const handle = await open(temporaryPath, "w", 0o600)
    try {
      try {
        await handle.writeFile(content, "utf8")
        await handle.sync()
      } finally {
        await handle.close()
      }
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined)
      throw error
    }
    try {
      await rename(temporaryPath, this.filePath)
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined)
      throw error
    }
  }

  /**
   * The renderer never holds a saved password, so it omits `password` for a machine it did not just
   * edit. Fill that from the saved profile for the same endpoint. Only the exact host string, port and
   * username inherit: a changed endpoint gets an empty password rather than the old secret, so a saved
   * credential is never sent anywhere it was not saved for. Runtime profiles are never consulted.
   */
  withSavedPassword(value: unknown): unknown {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value
    const candidate = value as Record<string, unknown>
    if (candidate.password !== undefined) return value
    const host = typeof candidate.host === "string" ? candidate.host.trim().toLowerCase() : undefined
    if (host === undefined) return { ...candidate, password: "" }
    const matches = (profile: DesktopProfile) => sameEndpoint(profile, host, candidate.port, candidate.username)
    // Its own saved profile first: two machines on one endpoint must not trade passwords.
    const own = typeof candidate.id === "string" ? this.profiles.get(candidate.id) : undefined
    const saved = own && matches(own) ? own : [...this.profiles.values()].find(matches)
    return { ...candidate, password: saved?.password ?? "" }
  }

  replace(value: unknown, requestedRevision?: number): Promise<ProfileRegistryChange> {
    const profiles = validateDesktopProfiles(Array.isArray(value) ? value.map((entry) => this.withSavedPassword(entry)) : value)
    if (requestedRevision !== undefined && (!Number.isSafeInteger(requestedRevision) || requestedRevision < 1)) {
      throw new DesktopProfileError("Profile revision is invalid")
    }
    for (const profile of profiles) {
      if (this.runtimeProfiles.has(profile.id)) throw new DesktopProfileError("Profile ID is owned by the desktop runtime")
    }
    // Renderer revisions are session-local and restart after a renderer reload. The queue defines
    // update order; main assigns the durable revision so a reloaded renderer cannot be mistaken for
    // a stale writer and left with a registry that disagrees with its saved profiles.
    const revision = ++this.nextRevision
    const operation = this.writeQueue.then(async () => {
      const next = new Map(profiles.map((profile) => [profile.id, profile]))
      await this.writeAtomic(this.serialize(profiles), revision)
      const change = this.changeFor(next, revision, this.profiles)
      this.profiles = next
      return change
    })
    this.writeQueue = operation.then(() => undefined, () => undefined)
    return operation
  }

  /** Install or rotate a main-process-owned profile without ever touching persistent storage. */
  setRuntimeProfile(value: unknown): ProfileRegistryChange {
    const profile = validateDesktopProfile(value)
    if (this.profiles.has(profile.id)) throw new DesktopProfileError("Runtime profile ID collides with a saved profile")
    const previous = this.runtimeProfiles.get(profile.id)
    this.runtimeProfiles.set(profile.id, profile)
    const revision = ++this.nextRevision
    return {
      revision,
      acceptedProfileIDs: this.ids(),
      changedProfileIDs: previous && sameProfile(previous, profile) ? [] : [profile.id],
      removedProfileIDs: [],
      unchangedProfileIDs: previous && sameProfile(previous, profile) ? [profile.id] : []
    }
  }

  /** Remove a volatile profile and tell live transports to close subscriptions that used it. */
  clearRuntimeProfile(id: string): ProfileRegistryChange {
    const removed = this.runtimeProfiles.delete(id)
    const revision = ++this.nextRevision
    return {
      revision,
      acceptedProfileIDs: this.ids(),
      changedProfileIDs: [],
      removedProfileIDs: removed ? [id] : [],
      unchangedProfileIDs: []
    }
  }

  private changeFor(next: Map<string, DesktopProfile>, revision: number, previous = this.profiles): ProfileRegistryChange {
    const changedProfileIDs: string[] = []
    const removedProfileIDs: string[] = []
    const unchangedProfileIDs: string[] = []
    for (const [id, profile] of next) {
      const old = previous.get(id)
      if (old && sameProfile(old, profile)) unchangedProfileIDs.push(id)
      else changedProfileIDs.push(id)
    }
    for (const id of previous.keys()) {
      if (!next.has(id)) removedProfileIDs.push(id)
    }
    return {
      revision,
      acceptedProfileIDs: [...next.keys()],
      changedProfileIDs,
      removedProfileIDs,
      unchangedProfileIDs
    }
  }

  get(id: string): DesktopProfile {
    const profile = this.runtimeProfiles.get(id) ?? this.profiles.get(id)
    if (!profile) throw new DesktopProfileError("Unknown server profile")
    return profile
  }

  has(id: string): boolean {
    return this.runtimeProfiles.has(id) || this.profiles.has(id)
  }

  ids(): string[] {
    return [...this.runtimeProfiles.keys(), ...this.profiles.keys()]
  }
}
