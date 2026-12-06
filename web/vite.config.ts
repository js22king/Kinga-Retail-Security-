import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// VITE_API_URL points at the backend; without it the app runs on built-in mock data.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: process.env.API_PROXY ? { '/api': process.env.API_PROXY } : undefined,
  },
});
