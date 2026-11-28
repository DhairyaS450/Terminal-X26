import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const HUB = `http://127.0.0.1:${process.env.SPOKEN_PARTS_PORT ?? 4517}`;

export default defineConfig({
  plugins: [react()],
  worker: { format: "es" },
  build: { target: "es2022", chunkSizeWarningLimit: 4000 },
  optimizeDeps: { exclude: ["replicad-opencascadejs"] },
  server: {
    port: 5273,
    strictPort: true,
    proxy: {
      "/api": { target: HUB, changeOrigin: false },
      "/ws": { target: HUB, ws: true, changeOrigin: false },
    },
  },
  test: { include: ["tests/**/*.test.ts"], exclude: ["tests/out/**", "node_modules/**"], testTimeout: 60000, hookTimeout: 60000, pool: "forks" },
} as never);
