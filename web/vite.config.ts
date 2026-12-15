import { defineConfig, type Plugin } from "vite"
import react from "@vitejs/plugin-react"

// Saved machine passwords live in localStorage, so injected script is the threat: block inline and
// foreign script. connect-src stays open because users point the app at arbitrary machines.
// Build-only: the dev server injects an inline React Refresh preamble this policy would block.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: http: https:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src * blob:",
  "object-src 'none'",
  "base-uri 'self'"
].join("; ")

const contentSecurityPolicy = (): Plugin => ({
  name: "harness-content-security-policy",
  apply: "build",
  transformIndexHtml: () => [{
    tag: "meta",
    attrs: { "http-equiv": "Content-Security-Policy", content: CONTENT_SECURITY_POLICY },
    injectTo: "head-prepend"
  }]
})

export default defineConfig({
  plugins: [react(), contentSecurityPolicy()]
})
