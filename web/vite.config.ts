/// <reference types="vitest/config" />
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Local dev: put a config.json in web/public (see README) and set TRAILVIEW_URL to the
// CloudFront URL so /api is proxied to the deployed API.
export default defineConfig({
  plugins: [react()],
  build: { sourcemap: false, assetsInlineLimit: 0 },
  server: {
    port: 5173,
    proxy: process.env.TRAILVIEW_URL
      ? { "/api": { target: process.env.TRAILVIEW_URL, changeOrigin: true } }
      : undefined,
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    css: false,
  },
});
