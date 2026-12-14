import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The status API runs separately; in development the page reaches it through this proxy.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { "/api": { target: process.env.VITE_API_TARGET ?? "http://127.0.0.1:8787", changeOrigin: true } },
  },
});
