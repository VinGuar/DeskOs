import { defineConfig } from "vite";

// Vite 8 transforms TSX with Oxc and the automatic React runtime by default.
export default defineConfig({
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // No inline scripts: the daemon's CSP is script-src 'self'.
    assetsInlineLimit: 0,
    sourcemap: false,
  },
});
