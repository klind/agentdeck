import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // read VITE_* variables from the repo-root .env, same file the server uses
  envDir: "..",
  server: {
    port: 5173,
    // the server's CORS only allows :5173, so fail loudly instead of moving ports
    strictPort: true,
  },
});
