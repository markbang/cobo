import babel from "@rolldown/plugin-babel";
import stylex from "@stylexjs/unplugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": "http://127.0.0.1:3000",
      "^/w(?:/|\\?|$)": "http://127.0.0.1:3000",
    },
  },
  plugins: [
    tanstackStart(),
    stylex.vite({
      devMode: "css-only",
      lightningcssOptions: {
        targets: { chrome: 123 << 16, firefox: 120 << 16, safari: (17 << 16) + (5 << 8) },
      },
    }),
    react(),
    babel({ presets: [reactCompilerPreset()] }),
  ],
});
