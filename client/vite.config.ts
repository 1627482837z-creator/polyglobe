import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const clientDir = fileURLToPath(new URL(".", import.meta.url));

// 第四阶段性能优化：Globe 是懒加载大包（Three.js），浏览器要等主包执行到
// lazy() 才发现它，首屏并行度不够。构建时把 Globe chunk 的 hash 文件名
// 注入 index.html 的 modulepreload，让它与主包并行下载。hash 每次构建
// 自动跟随，不写死文件名；找不到 chunk 时不注入，不影响构建。
function preloadGlobeChunk(): Plugin {
  let globeChunkFile: string | null = null;
  return {
    name: "preload-globe-chunk",
    apply: "build",
    generateBundle(_options, bundle) {
      for (const item of Object.values(bundle)) {
        if (item.type !== "chunk") continue;
        const facade = item.facadeModuleId ?? "";
        if (facade.endsWith("/Globe.tsx") || item.name === "Globe") {
          globeChunkFile = item.fileName;
          break;
        }
      }
    },
    transformIndexHtml: {
      order: "post",
      handler() {
        if (!globeChunkFile) return [];
        return [
          {
            tag: "link",
            attrs: { rel: "modulepreload", crossorigin: true, href: `/${globeChunkFile}` },
            injectTo: "head" as const,
          },
        ];
      },
    },
  };
}

export default defineConfig({
  root: clientDir,
  publicDir: false, // Legacy Earth imagery is no longer used.
  plugins: [react(), preloadGlobeChunk()],
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:3000",
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
