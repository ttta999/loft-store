import assert from 'node:assert/strict'

export const project = process.env.LOFT_LOCAL_SUPABASE_PROJECT ?? 'loft-security-local'
assert.ok(['loft-security-local', 'loft-security-review'].includes(project), 'Choose a known synthetic local project')
const review = project === 'loft-security-review'
export const apiPort = review ? '56331' : '56321'
export const dbPort = review ? '56332' : '56322'
export const network = review ? 'loft-security-review-loopback' : 'loft-security-loopback'
export const databaseContainer = 'supabase_db_' + project
export const endpoint = 'http://127.0.0.1:' + apiPort
export const workdir = process.env.LOFT_LOCAL_SUPABASE_DIR ?? '/tmp/' + project
