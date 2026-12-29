import { defineConfig } from '@playwright/test';

/** The long-run test. It takes hours, so it is separate from the normal E2E tests. */
export default defineConfig({
  testDir: './soak',
  forbidOnly: true,
  workers: 1,
  reporter: 'list',
  // The test ends by itself after SOAK_MINUTES.
  timeout: 0,
  webServer: {
    command: 'npm run examples:build && npx vite preview --config vite.examples.config.ts --port 4174 --strictPort --host 127.0.0.1',
    url: 'http://127.0.0.1:4174',
    timeout: 60_000,
  },
});
