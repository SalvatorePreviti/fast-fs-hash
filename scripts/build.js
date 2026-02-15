import { exec } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'

const execAsync = promisify(exec)

const __dirname = dirname(fileURLToPath(import.meta.url))
const packageDir = resolve(__dirname, '../packages/vite-plugin-pre-bundle')
const distDir = resolve(packageDir, 'dist')

// Ensure dist directory exists
mkdirSync(distDir, { recursive: true })

async function buildJavaScriptBundle() {
  console.time('Building JavaScript bundle...')
  await build({
    entryPoints: [resolve(packageDir, 'src/index.ts')],
    bundle: true,
    outfile: resolve(distDir, 'index.mjs'),
    format: 'esm',
    platform: 'node',
    target: 'node22',
    external: ['vite'],
    sourcemap: true,
    minify: false,
    treeShaking: true,
  })
  console.timeEnd('Building JavaScript bundle...')
}

async function generateTypeDeclarations() {
  console.time('Generating TypeScript declarations...')
  await execAsync('npx tsc --declaration --emitDeclarationOnly --outDir dist', {
    cwd: packageDir,
  })
  console.timeEnd('Generating TypeScript declarations...')
}

// Run esbuild bundle and TypeScript declarations in parallel
console.time('Build completed')
await Promise.all([buildJavaScriptBundle(), generateTypeDeclarations()])
console.timeEnd('Build completed')
