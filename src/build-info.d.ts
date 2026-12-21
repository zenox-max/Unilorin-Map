// Build-time constants injected by vite.config.ts (see its `define` block).
// They identify which commit a deployed bundle was built from; they never
// contain secrets.
declare const __BUILD_COMMIT__: string;
declare const __BUILD_TIME__: string;

interface Window {
  /** Diagnostic build identity: commit SHA and build timestamp of this bundle. */
  __UNILORIN_BUILD__?: { commit: string; builtAt: string };
}
