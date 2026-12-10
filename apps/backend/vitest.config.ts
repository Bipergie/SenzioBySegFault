import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    env: { MESSAGE_ENCRYPTION_KEY: process.env.MESSAGE_ENCRYPTION_KEY ?? '1'.repeat(64) },
  },
});
