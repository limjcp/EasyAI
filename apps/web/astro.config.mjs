import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';

export default defineConfig({
  site: process.env.SITE_URL ?? 'http://localhost:4321',
  output: 'static',
  integrations: [
    mdx(),
    sitemap({ filter: (page) => !new URL(page).pathname.startsWith('/chat') }),
  ],
  vite: {
    server: {
      proxy: {
        '/v1': 'http://localhost:3000',
        '/health': 'http://localhost:3000',
      },
    },
  },
});
