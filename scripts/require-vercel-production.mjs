if (process.env.VERCEL_ENV !== 'production' || process.env.VERCEL_GIT_COMMIT_REF !== 'main') {
  console.error('This Vercel project only builds its protected production branch. Use the local isolated environment.')
  process.exit(1)
}
