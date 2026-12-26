import http from "node:http"
import { authenticateDaemonRequest, guardRequestHandler, writeJSON } from "./http-policy.js"

export const SESSION_ARCHIVE_ROUTE = "/v1/session-archive"
const MAX_BODY_BYTES = 8 * 1024

function requestError(message) {
  const error = new Error(message)
  error.code = "invalid_request"
  return error
}

async function readJSONBody(request) {
  request.setEncoding("utf8")
  let body = ""
  for await (const chunk of request) {
    body += chunk
    if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) throw requestError("Archive request is too large")
  }
  try {
    const parsed = JSON.parse(body)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
  } catch { /* reported below */ }
  throw requestError("Archive request must be a JSON object")
}

/** Authenticated list of archived Sessions. Everything else goes untouched to the inner server. */
export function createSessionArchiveServer({ innerServer, config, machineID, store, createServer = http.createServer }) {
  return createServer(guardRequestHandler(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`)
    if (url.pathname !== SESSION_ARCHIVE_ROUTE) {
      innerServer.emit("request", request, response)
      return
    }
    if (!authenticateDaemonRequest(request, response, config)) return
    try {
      if (request.method === "GET") {
        writeJSON(response, 200, { machineID, sessions: await store.list() })
        return
      }
      if (request.method === "POST") {
        writeJSON(response, 200, { machineID, sessions: await store.set(await readJSONBody(request)) })
        return
      }
      response.writeHead(405, { Allow: "GET, POST, OPTIONS" })
      response.end()
    } catch (error) {
      writeJSON(response, error?.code === "invalid_request" ? 400 : 500, {
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }))
}
