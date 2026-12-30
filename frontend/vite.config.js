import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Validate the resolved value from Vite's active mode before serving or bundling it.
export function validateApiUrl({ env, command }) {
  // The storefront consumes one public build setting. Avoid exposing backend
  // credentials even when someone accidentally gives them a VITE_ prefix.
  if (Object.keys(env).some(key => key.startsWith('VITE_') && key !== 'VITE_API_URL')) {
    throw new Error('Only VITE_API_URL is allowed in public storefront settings.');
  }
  const value = env.VITE_API_URL?.trim();
  if (!value) return;

  const url = URL.parse(value, 'https://storefront.invalid');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url?.hostname);
  const rootPath = /^\/(?!\/)/.test(value);
  const absolute = /^https?:\/\/[^/@]+(?:\/|$)/i.test(value);
  if (!url || url.username || url.password || (process.env.VERCEL === '1' && local) || (!rootPath && !absolute) || /[\s\\?#\x00-\x1f]/.test(value) ||
      (command === 'build' && url.protocol === 'http:' && !local)) {
    throw new Error('Invalid VITE_API_URL. Use a root-relative path or an HTTPS API base without credentials, query or fragment.');
  }
}

export default defineConfig({
  plugins: [react(), { name: 'validate-api-url', configResolved: validateApiUrl }],
  server: {
    port: 5173
  }
});