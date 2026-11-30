import assert from 'node:assert/strict'

export const localProject = process.env.LOFT_LOCAL_SUPABASE_PROJECT ?? 'loft-security-local'
assert.ok(['loft-security-local', 'loft-security-keys'].includes(localProject), 'Select a dedicated synthetic project')
const separateStack = localProject === 'loft-security-keys'
export const workdir = process.env.LOFT_LOCAL_SUPABASE_DIR ?? '/tmp/' + localProject
export const network = separateStack ? 'loft-security-keys-loopback' : 'loft-security-loopback'
export const apiPort = separateStack ? '56421' : '56321'
export const dbPort = separateStack ? '56422' : '56322'
