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

const MAX_TIMER_MS = 2 ** 31 - 1

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

const rule = (expected, accepts) => ({ expected, accepts })
// A NUL byte cannot be part of a command line or an environment: spawn() throws on it.
const isText = (value) => typeof value === "string" && !value.includes("\0")
const isName = (value) => isText(value) && Boolean(value.trim())

const NAME = rule("a non-empty string", isName)
const FLAG = rule("true or false", (value) => typeof value === "boolean")
const TEXT_LIST = rule("an array of strings", (value) => Array.isArray(value) && value.every(isText))
const NAME_LIST = rule("an array of non-empty strings", (value) => Array.isArray(value) && value.every(isName))
const TEXT_MAP = rule("an object of strings", (value) => isRecord(value) && Object.values(value).every(isText))
const CONTRACT = rule("an object of non-empty strings", (value) => isRecord(value) && Object.values(value).every(isName))
const DELAY = rule("a whole number of milliseconds", (value) => Number.isInteger(value) && value >= 0 && value <= MAX_TIMER_MS)
const TIMEOUT = rule("a whole number of milliseconds above 0", (value) => DELAY.accepts(value) && value > 0)
const oneOf = (...values) => rule(values.map((value) => JSON.stringify(value)).join(" or "), (value) => values.includes(value))

/**
 * Fields a JSON profile may set, each with the shape the runtime relies on. Anything else is
 * dropped. The runtime reads these fields without checking them, because a built-in profile is
 * code reviewed with it; a file on the user's machine is not, so a field cannot be allowed here
 * without a rule. Hooks that a built-in profile declares as functions have no JSON form.
 */
const EXTERNAL_PROVIDER_FIELDS = Object.freeze({
  id: NAME,
  label: NAME,
  command: NAME,
  args: TEXT_LIST,
  detectCommands: NAME_LIST,
  launchPriority: rule("a finite number", Number.isFinite),
  authenticate: FLAG,
  authMethod: NAME,
  environment: TEXT_MAP,
  permissionMode: oneOf("prompt", "allow"),
  capabilities: rule('an object of true/false values (midTurnPrompt: "queue" or "steer")', (value) => isRecord(value)
    && Object.entries(value).every(([name, item]) => name === "midTurnPrompt" ? item === "queue" || item === "steer" : typeof item === "boolean")),
  sessionContract: CONTRACT,
  lifecycleContract: CONTRACT,
  modelVariantConfigIDs: NAME_LIST,
  modelVariantDefaultValues: NAME_LIST,
  excludedModelValuePrefixes: NAME_LIST,
  inlineModelVariantValues: NAME_LIST,
  modelProviderOrder: NAME_LIST,
  modelProviderLabels: TEXT_MAP,
  packageStartupTimeoutMs: TIMEOUT,
  sessionListScope: oneOf("project"),
  preserveListedTimestamps: FLAG,
  reloadOnHistoryRefresh: FLAG,
  replaySettleMs: DELAY,
  promptSettleMs: DELAY,
  requireExistingDirectory: FLAG,
  requireAssistantResponse: FLAG,
  recoverMissingSessionOnPrompt: FLAG,
  assistantMessageIDsSeparateReplies: FLAG,
  preferListedTitles: FLAG
})

/** The names of the fields a JSON profile may set. */
export const EXTERNAL_PROVIDER_FIELD_NAMES = Object.freeze(Object.keys(EXTERNAL_PROVIDER_FIELDS))

export function externalAcpProviderDirectory(stateDirectory) {
  return path.join(stateDirectory, "acp-providers")
}

/** Keep the known fields of a profile, and refuse the profile when one has the wrong shape. */
function pickProviderFields(value) {
  const definition = {}
  for (const [name, { expected, accepts }] of Object.entries(EXTERNAL_PROVIDER_FIELDS)) {
    if (!Object.hasOwn(value, name)) continue
    if (!accepts(value[name])) throw new Error(`'${name}' must be ${expected}`)
    definition[name] = value[name]
  }
  return definition
}

const defaultWarn = (message) => process.stderr.write(`[acp-providers] ${message}\n`)

/**
 * Read every valid external provider from `directory`.
 *
 * A file that is unreadable, malformed, or that claims a reserved id is skipped and reported
 * through `warn`: one bad file must neither stop the daemon from starting nor hide the valid
 * providers next to it. Synchronous, because it runs before options are parsed.
 */
export function readExternalAcpProviders({
  directory,
  warn = defaultWarn,
  reservedIDs = [],
  readDirectory = (target) => readdirSync(target, { withFileTypes: true })
}) {
  let entries
  try {
    entries = readDirectory(directory)
  } catch (error) {
    if (error?.code !== "ENOENT") warn(`Cannot read external ACP provider directory ${directory}: ${error.message}`)
    return []
  }
  return parseExternalAcpProviderFiles(directory, entries, { warn, reservedIDs })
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
        skip(`id '${definition.id}' belongs to a harness Harness Remote ships`)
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
  // The first profile registered for an id stays, so the restore function of a call removes only
  // what that call added.
  const known = new Set(externalProviders.map((provider) => provider.id))
  const added = providers.filter((provider) => !known.has(provider.id))
  externalProviders = Object.freeze([...externalProviders, ...added])
  return () => {
    externalProviders = Object.freeze(externalProviders.filter((provider) => !added.includes(provider)))
  }
}
