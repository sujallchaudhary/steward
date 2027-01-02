import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// Dev: the API runs on :8080. Host is passed through (changeOrigin: false), so Steward detects
// http://localhost:5173 as its address; PUBLIC_URL=http://localhost:5173 makes the first login link land here too.
const api = { target: "http://localhost:8080", changeOrigin: false };
export default defineConfig({
  plugins: [react(), tailwindcss()],
  // Dev-only fixtures: /api/models/* (lib/models-mock.ts) and background tasks + schedules (lib/tasks-mock.ts).
  // Off unless built with VITE_MOCK_MODELS=1 / VITE_MOCK_TASKS=1.
  define: {
    __MOCK_MODELS__: JSON.stringify(process.env.VITE_MOCK_MODELS === "1"),
    __MOCK_TASKS__: JSON.stringify(process.env.VITE_MOCK_TASKS === "1"),
  },
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: { port: 5173, proxy: { "/api": api, "/auth": api, "/connectors/google": api, "/health": api } },
  build: { outDir: "dist", emptyOutDir: true },
});
