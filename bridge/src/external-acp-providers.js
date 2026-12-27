import { readdir, readFile } from "node:fs/promises"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { defineAcpProvider } from "./acp-provider-kit.js"

/**
 * External ACP harnesses.
 *
 * Harness Remote ships the harnesses it validates itself. A harness it does not ship — a
 * community agent, an in-house one, or an adapter maintained somewhere else — is still an
 * ordinary ACP provider: one command starts it, it answers the same JSON-RPC over stdio, and it
 * declares the same Session and lifecycle contract. The only thing that made such a harness
 * impossible was that the provider registry was a hard-coded list.
 *
 * An external provider is a JSON file in `<state-dir>/acp-providers/`. It is data, not code: the
 * daemon never imports anything from that directory, so a profile cannot run code inside the
 * daemon, and a broken file can only be skipped. A file names the same fields a built-in profile
 * declares, minus the hooks a built-in profile carries as JavaScript (a journal reader, a model
 * catalog, an authenticator). An adapter that needs one of those belongs in this repository.
 */

export const EXTERNAL_PROVIDER_SCHEMA_VERSION = 1
const MAX_PROVIDER_FILE_BYTES = 64 * 1024

/** Fields a JSON profile may set. Anything else is dropped before validation sees it. */
const EXTERNAL_PROVIDER_FIELDS = [
  "id",
  "label",
  "command",
  "args",
  "detectCommands",
  "launchPriority",
  "authenticate",
  "authMethod",
  "environment",
  "permissionMode",
  "capabilities",
  "sessionContract",
  "lifecycleContract",
  "modelVariantConfigIDs",
  "modelVariantDefaultValues",
  "excludedModelValuePrefixes",
  "inlineModelVariantValues",
  "modelProviderOrder",
  "modelProviderLabels",
  "packageStartupTimeoutMs",
  "sessionListScope",
  "preserveListedTimestamps",
  "reloadOnHistoryRefresh",
  "replaySettleMs",
  "promptSettleMs",
  "requireExistingDirectory",
  "requireAssistantResponse",
  "recoverMissingSessionOnPrompt",
  "assistantMessageIDsSeparateReplies",
  "preferListedTitles",
  "listedTitle"
]

export function externalAcpProviderDirectory(stateDirectory) {
  return path.join(stateDirectory, "acp-providers")
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function pickProviderFields(value) {
  return Object.fromEntries(Object.entries(value).filter(([key]) => EXTERNAL_PROVIDER_FIELDS.includes(key)))
}

/**
 * Read every valid external provider from `directory`.
 *
 * A file that is unreadable, malformed, or that claims the id of a built-in harness is skipped
 * and reported through `warn`: one bad file must neither stop the daemon from starting nor hide
 * the valid providers next to it.
 */
const defaultWarn = (message) => process.stderr.write(`[acp-providers] ${message}\n`)

export async function loadExternalAcpProviders({
  directory,
  warn = defaultWarn,
  reservedIDs = [],
  readDirectory = (target) => readdir(target, { withFileTypes: true })
} = {}) {
  if (typeof directory !== "string" || !directory.trim()) throw new Error("External ACP providers require a directory")
  let entries
  try {
    entries = await readDirectory(directory)
  } catch (error) {
    if (error?.code === "ENOENT") return []
    warn(`Cannot read external ACP provider directory ${directory}: ${error.message}`)
    return []
  }
  return readExternalAcpProviderFiles(directory, { entries, warn, reservedIDs })
}

/**
 * Synchronous form of the reader, for option parsing. `entries` saves a second directory read
 * when the caller already has one.
 */
export function readExternalAcpProviderFiles(directory, { entries, warn = defaultWarn, reservedIDs = [], readDirectory } = {}) {
  const list = entries ?? readProviderDirectorySync(directory, warn, readDirectory)
  if (!list) return []
  return parseExternalAcpProviderFiles(directory, list, { warn, reservedIDs })
}

function readProviderDirectorySync(directory, warn, readDirectory = (target) => readdirSync(target, { withFileTypes: true })) {
  try {
    return readDirectory(directory)
  } catch (error) {
    if (error?.code === "ENOENT") return null
    warn(`Cannot read external ACP provider directory ${directory}: ${error.message}`)
    return []
  }
}

function parseExternalAcpProviderFiles(directory, entries, { warn, reservedIDs }) {
  const providers = []
  const seen = new Set()
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".json")) continue
    const file = path.join(directory, entry.name)
    const skip = (reason) => warn(`Ignoring external ACP provider ${file}: ${reason}`)
    let provider
    try {
      const raw = readFileSync(file, "utf8")
      if (Buffer.byteLength(raw, "utf8") > MAX_PROVIDER_FILE_BYTES) {
        skip(`the file is larger than ${MAX_PROVIDER_FILE_BYTES} bytes`)
        continue
      }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch (error) {
        skip(`invalid JSON (${error instanceof Error ? error.message : String(error)})`)
        continue
      }
      if (!isRecord(parsed)) {
        skip("the file must contain one JSON object")
        continue
      }
      if (parsed.schemaVersion !== EXTERNAL_PROVIDER_SCHEMA_VERSION) {
        skip(`schemaVersion must be ${EXTERNAL_PROVIDER_SCHEMA_VERSION}`)
        continue
      }
      const definition = pickProviderFields(parsed)
      if (reservedIDs.includes(definition.id)) {
        skip(`id '${definition.id}' belongs to a built-in harness`)
        continue
      }
      provider = defineAcpProvider(definition)
    } catch (error) {
      skip(error instanceof Error ? error.message : String(error))
      continue
    }
    if (seen.has(provider.id)) {
      skip(`another file already provides '${provider.id}'`)
      continue
    }
    seen.add(provider.id)
    providers.push(Object.freeze({ ...provider, external: true, source: file }))
  }
  return providers.sort((left, right) => left.id.localeCompare(right.id))
}

let externalProviders = Object.freeze([])

/** Every external provider registered in this process, in id order. */
export function registeredExternalAcpProviders() {
  return externalProviders
}

/**
 * Add external providers to this process for the rest of its life.
 *
 * `harness-profiles.js` rebuilds its provider registry from the built-in profiles plus these
 * providers, so every consumer — option parsing, usage text, PATH detection, the launch plan,
 * the daemon's host list — learns about an external harness through the lookup it already
 * performs. Nothing downstream gains a harness-name conditional.
 *
 * Returns a function that removes exactly the providers that were added.
 */
export function addExternalAcpProviders(providers) {
  // The same file is read twice on purpose: once while parsing options, once at daemon startup.
  // The first profile registered for an id is the one that stays, so the second read changes
  // nothing and the restore function of either call removes only what that call added.
  const known = new Set(externalProviders.map((provider) => provider.id))
  const added = providers.filter((provider) => !known.has(provider.id))
  externalProviders = Object.freeze([...externalProviders, ...added])
  return () => {
    externalProviders = Object.freeze(externalProviders.filter((provider) => !added.includes(provider)))
  }
}
