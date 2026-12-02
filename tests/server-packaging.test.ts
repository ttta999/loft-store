import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

test('each Vercel API entrypoint type-checks with the root TypeScript options', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const config = ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile)
  assert.equal(config.error, undefined)
  const { options, errors } = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, root)
  const entrypoints = (await readdir(join(root, 'api'))).filter(file => file.endsWith('.ts'))
  assert.ok(entrypoints.length > 0)

  const diagnostics = [...errors]
  for (const entrypoint of entrypoints) {
    // Checking one entrypoint at a time prevents another function's imports
    // from supplying ambient Node types that this bundle would otherwise lack.
    const program = ts.createProgram([join(root, 'api', entrypoint)], {
      target: ts.ScriptTarget.ES2021,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      ...options,
      noEmit: true,
    })
    diagnostics.push(...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics())
    for (const file of program.getSourceFiles()) {
      if (file.isDeclarationFile || program.isSourceFileFromExternalLibrary(file)) continue
      diagnostics.push(...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file))
    }
  }
  assert.equal(ts.formatDiagnostics(diagnostics, {
    getCanonicalFileName: filename => filename,
    getCurrentDirectory: () => root,
    getNewLine: () => '\n',
  }), '')
})
