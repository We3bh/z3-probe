import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig(({ command }) => {
  if (command === "build") {
    process.env.NODE_ENV = "production";
  }
  return {
    base: "./",
    ...(command === "build"
      ? {
          define: {
            "process.env.NODE_ENV": JSON.stringify("production"),
          },
          esbuild: {
            jsxDev: false,
            legalComments: "none",
          },
        }
      : {}),
    plugins: [react(), tailwindcss()],
    server: {
      host: "127.0.0.1",
      port: 5173,
      proxy: {
        "/api": {
          target: "http://127.0.0.1:8088",
          changeOrigin: false,
        },
      },
    },
    build: {
      outDir: "dist/web",
      emptyOutDir: true,
      sourcemap: false,
      assetsInlineLimit: 0,
      modulePreload: {
        polyfill: false,
      },
      target: "es2022",
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (
              id.includes("node_modules/react/") ||
              id.includes("node_modules/react-dom/") ||
              id.includes("node_modules/scheduler/") ||
              id.includes("node_modules/uplot/")
            ) {
              return "vendor";
            }
            return undefined;
          },
        },
      },
      minify: "terser",
      terserOptions: {
        module: true,
        ecma: 2022,
        mangle: {
          toplevel: true,
        },
        compress: {
          passes: 5,
          ecma: 2022,
          module: true,
          pure_getters: true,
          unsafe_arrows: true,
        },
        format: {
          comments: false,
        },
      },
    },
  };
});
