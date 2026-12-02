import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";

export default defineConfig({
  base: "/",
  plugins: [solid()],
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:3080"
    }
  },
  build: {
    outDir: "dist",
    target: "es2022"
  }
});
