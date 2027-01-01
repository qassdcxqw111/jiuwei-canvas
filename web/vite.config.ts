import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";

// base './' : GitHub Pages 子路径 / 本地 file:// / 任意静态托管都能跑
// SINGLE=1 : 打成一个自包含 HTML（双击打开、拖到任何免费托管即可）
const single = process.env.SINGLE === "1";

export default defineConfig({
  base: "./",
  plugins: [react(), ...(single ? [viteSingleFile()] : [])],
  build: {
    target: "es2020",
    chunkSizeWarningLimit: 900,
    rollupOptions: single
      ? {}
      : {
          output: {
            manualChunks: {
              react: ["react", "react-dom"],
              flow: ["@xyflow/react"],
            },
          },
        },
  },
});
