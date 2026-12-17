import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';
import tailwindConfig from './spa/tailwind.config.js';

const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf-8'));

export default defineConfig(({ mode }) => {
  const spaDir = fileURLToPath(new URL('./spa', import.meta.url));
  const env = { ...loadEnv(mode, process.cwd(), ''), ...loadEnv(mode, spaDir, ''), ...loadEnv('production', spaDir, '') };
  const backendUrls = String(env.VITE_API_BASE_URL || '').split(',').map((url) => url.trim()).filter(Boolean);
  const backendUrl = backendUrls[0] || env.BACKEND_URL || process.env.BACKEND_URL || 'https://soulstash-light-backend.onrender.com';
  const tmdbProxyDevUrl = env.TMDB_PROXY_DEV_URL || `http://localhost:${env.TMDB_PROXY_PORT || 8787}`;

  return {
    root: 'spa',
    plugins: [
      react(),
      VitePWA({
        registerType: 'autoUpdate',
        workbox: {
          globPatterns: ['**/*.{js,css,html,ico,png,svg,webp}'],
          runtimeCaching: [
            {
              urlPattern: /^https:\/\/image\.tmdb\.org\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'tmdb-image-cache',
                expiration: {
                  maxEntries: 500,
                  maxAgeSeconds: 60 * 60 * 24 * 30 // 30 days
                },
                cacheableResponse: {
                  statuses: [0, 200]
                }
              }
            },
            {
              urlPattern: ({ url }) => url.pathname.startsWith('/3/') || url.pathname.startsWith('/tmdb/3/'),
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: 'tmdb-proxy-cache',
                expiration: {
                  maxEntries: 100,
                  maxAgeSeconds: 60 * 60 * 24 // 24 hours
                },
                cacheableResponse: {
                  statuses: [0, 200]
                }
              }
            }
          ]
        }
      })
    ],
    server: {
      port: 5173,
      proxy: {
        '/api': {
          target: backendUrl,
          changeOrigin: true
        },
        '/tmdb': {
          target: tmdbProxyDevUrl,
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/tmdb/, '')
        }
      }
    },
    css: {
      postcss: {
        plugins: [tailwindcss(tailwindConfig), autoprefixer()]
      }
    },
    define: {
      __APP_VERSION__: JSON.stringify(`v${pkg.version}`),
      __APP_VERSION_RAW__: JSON.stringify(pkg.version)
    },
    build: {
      outDir: 'dist',
      emptyOutDir: true
    }
  };
});
