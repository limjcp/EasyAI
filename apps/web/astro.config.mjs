import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

export default defineConfig({
  site: process.env.SITE_URL ?? 'http://localhost:4321',
  output: 'static',
  integrations: [sitemap()],
  vite: {
    server: {
      proxy: {
        '/v1': 'http://localhost:3000',
        '/health': 'http://localhost:3000',
      },
    },
  },
});
