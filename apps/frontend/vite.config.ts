import preact from '@preact/preset-vite'
import { defineConfig, loadEnv } from 'vite'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const { SENZIO_DEV_API_TARGET = 'http://127.0.0.1:3000' } = loadEnv(mode, process.cwd(), 'SENZIO_DEV_API_TARGET')
  return {
    plugins: [preact()],
    server: {
      proxy: {
        '/api/': { target: SENZIO_DEV_API_TARGET },
        '/socket.io/': { target: SENZIO_DEV_API_TARGET, ws: true },
      },
    },
  }
})
