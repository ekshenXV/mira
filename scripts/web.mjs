import { build } from 'esbuild'
import { mkdir, cp, readFile } from 'node:fs/promises'
const suppressor = 'node_modules/@sapphi-red/web-noise-suppressor/dist/'
await mkdir('build/web', { recursive: true })
await cp('ui/index.html', 'build/web/index.html')
// WebView2 always has WebAssembly SIMD, so only the SIMD build of RNNoise ships.
await cp(suppressor + 'rnnoise_simd.wasm', 'build/web/rnnoise.wasm')
await build({
  entryPoints: { app: 'src/main.ts', style: 'ui/style.css', gate: 'ui/gate.js', rnnoise: suppressor + 'rnnoise/workletProcessor.js' },
  outdir: 'build/web',
  bundle: true,
  format: 'esm',
  target: 'chrome120',
  // Interface sounds are small Ogg Opus files, bundled into the script as bytes.
  loader: { '.webp': 'copy', '.avif': 'copy', '.ogg': 'binary' },
  assetNames: '[name]',
  minify: true,
  legalComments: 'eof',
  define: {
    __APP_VERSION__: JSON.stringify(JSON.parse(await readFile('package.json', 'utf8')).version),
  },
})
