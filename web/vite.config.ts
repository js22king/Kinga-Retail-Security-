import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// VITE_API_URL points at the backend; without it the app runs on built-in mock data.
export default defineConfig({
  plugins: [react()],
  // Relative asset paths so the build also runs from a sub-path (artifact preview).
  base: './',
  // amazon-cognito-identity-js expects Node's `global`.
  define: { global: 'globalThis' },
  server: {
    // The editor imports the backend's pure domain code from ../src/domain.
    fs: { allow: ['..'] },
    proxy: process.env.API_PROXY ? { '/api': process.env.API_PROXY } : undefined,
  },
});
