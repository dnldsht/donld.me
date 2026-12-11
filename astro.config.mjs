import { defineConfig } from 'astro/config'
import unocss from 'unocss/astro'
import vercel from '@astrojs/vercel'
import sitemap from '@astrojs/sitemap'

export default defineConfig({
  site: 'https://donld.me',
  markdown: {
    shikiConfig: {
      theme: 'css-variables',
      wrap: false,
    },
  },
  integrations: [sitemap(), unocss(
    { injectReset: true },
  )],
  server: {
    port: 8000,
    host: true,
  },
  output: 'server',
  adapter: vercel(),
})
