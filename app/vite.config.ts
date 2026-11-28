import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The app lives in app/; it imports the SDK from src/ and the contracts' ABIs from artifacts/, one level up.
export default defineConfig({
  root: __dirname,
  plugins: [react()],
  define: { global: "globalThis" },
  server: { fs: { allow: [".."] } },
  build: { outDir: "dist", emptyOutDir: true, target: "es2022" },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
