function isLegacyServiceKey(value: string): boolean {
  const parts = value.split('.')
  if (parts.length !== 3 || !parts[1].startsWith('eyJ')) return false
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')).role === 'service_role'
  } catch {
    return false
  }
}

export function assertPublicEnv(env: Record<string, string>): void {
  for (const value of Object.values(env)) {
    if (value.trim().startsWith('sb_secret_') || isLegacyServiceKey(value.trim())) {
      throw new Error('A server-only Supabase key is configured as a public VITE_ variable.')
    }
  }
}
