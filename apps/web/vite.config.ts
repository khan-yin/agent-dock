import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { cpSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const apiTarget = process.env.AGENTDOCK_API_URL ?? 'http://127.0.0.1:4310';
const localRequire = createRequire(import.meta.url);

function pdfjsAssetsPlugin(): Plugin {
  const pdfjsRoot = dirname(localRequire.resolve('pdfjs-dist/package.json'));
  const cmapsSrc = join(pdfjsRoot, 'cmaps');
  let outDir = resolve(__dirname, 'dist');

  return {
    name: 'agentdock-pdfjs-cmaps',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use('/pdfjs/cmaps/', (req, res, next) => {
        const cleanName = decodeURIComponent((req.url ?? '').split('?')[0] ?? '').replace(/^\/+/, '');
        if (!cleanName || cleanName.includes('..') || cleanName.includes('/') || cleanName.includes('\\')) {
          return next();
        }
        const target = join(cmapsSrc, cleanName);
        if (!existsSync(target)) return next();
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(readFileSync(target));
      });
    },
    closeBundle() {
      if (existsSync(cmapsSrc)) {
        cpSync(cmapsSrc, join(outDir, 'pdfjs', 'cmaps'), { recursive: true });
      }
    }
  };
}

export default defineConfig({
  plugins: [react(), pdfjsAssetsPlugin()],
  server: { port: 4311, proxy: { '/api': { target: apiTarget, ws: true, changeOrigin: true } } },
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        sourcesRouter: resolve(__dirname, 'sources-router.html')
      },
      output: {
        manualChunks(id) {
          if (id.includes('/prism-react-renderer/')) return 'syntax-highlighter';
          if (id.includes('/pdfjs-dist/')) return 'pdfjs';
        }
      }
    }
  }
});
