import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const here = fileURLToPath(new URL(".", import.meta.url));

// Dev server for the demo only: serves the real SPA sources from ../../web/src with mocked auth and data.
export default defineConfig({
  root: here,
  plugins: [react()],
  server: { port: 5199, strictPort: true, fs: { allow: [fileURLToPath(new URL("../..", import.meta.url))] } },
});
