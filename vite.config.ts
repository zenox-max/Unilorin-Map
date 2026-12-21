import { defineConfig } from 'vite'
import { execSync } from 'node:child_process'

// Build identity: the commit this bundle is built from (safe to expose).
function gitCommit(): string {
  try {
    return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
  } catch {
    return 'dev'
  }
}

// https://vite.dev/config/
export default defineConfig({
  define: {
    __BUILD_COMMIT__: JSON.stringify(gitCommit()),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
  },
  server: {
    // Allow the Cloudflare quick-tunnel hostname (phone secure-context access)
    allowedHosts: ['.trycloudflare.com'],
  },
  devtools: {
    // Remove this `apply` property to enable devtools for build as well
    apply: 'serve',
  },
  build: {
    rolldownOptions: {
      output: {
        // Long-lived vendor chunks: MapLibre/Three.js rarely change, while
        // the app chunk changes with nearly every commit. Splitting them
        // lets the service worker + HTTP cache reuse the big vendor files
        // across app updates, so repeat visitors only re-download the
        // (smaller) app chunk after a deploy.
        manualChunks(id: string): string | undefined {
          if (id.includes('node_modules/maplibre-gl')) return 'vendor-maplibre';
          if (id.includes('node_modules/three')) return 'vendor-three';
          return undefined;
        },
      },
    },
  },
})
