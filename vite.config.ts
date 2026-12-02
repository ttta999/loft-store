import { defineConfig, loadEnv } from 'vite'
import { assertPublicEnv } from './scripts/assert-public-env.ts'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig(({ command, mode }) => {
  const vercelBuild = command === 'build' && (process.env.VERCEL === '1' || Boolean(process.env.VERCEL_ENV))
  if (vercelBuild && (process.env.VERCEL_ENV !== 'production' || process.env.VERCEL_GIT_COMMIT_REF !== 'main')) {
    throw new Error('Use the local isolated environment for non-production builds.')
  }
  const env = loadEnv(mode, process.cwd())
  assertPublicEnv(env)
  if (vercelBuild && (!env.VITE_SUPABASE_URL || !(env.VITE_SUPABASE_PUBLISHABLE_KEY ?? env.VITE_SUPABASE_ANON_KEY))) {
    throw new Error('Supabase browser configuration is incomplete.')
  }
  return {
    plugins: [react()],
  }
})
