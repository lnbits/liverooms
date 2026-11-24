import {mkdir, cp, readFile, writeFile, access} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
import path from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
process.chdir(root)
const tools = path.resolve(process.env.LIVEROOMS_BUILD_TOOLS || 'node_modules')
const {build} = await import(
  pathToFileURL(path.join(tools, 'esbuild/lib/main.js'))
)
await mkdir('build', {recursive: true})
await mkdir('static/ui', {recursive: true})
await mkdir('static/src', {recursive: true})
await mkdir('static/assets', {recursive: true})
await cp('ui/icon.png', 'static/assets/icon.png')
for (const file of ['app.js', 'runtime.js', 'iroh-bridge.js'])
  await cp('ui/' + file, 'static/ui/' + file)
for (const file of ['domain.js', 'protocol.js', 'webm.js'])
  await cp('src/' + file, 'static/src/' + file)
await cp('ui/app.css', 'static/app.css')
await build({
  entryPoints: ['src/index.js'],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  external: ['lnbits:*'],
  outfile: 'build/guest.js'
})
execFileSync(
  process.execPath,
  [
    path.join(tools, '.bin/jco'),
    'componentize',
    'build/guest.js',
    '--disable',
    'all',
    '--enable',
    'clocks',
    '--enable',
    'random',
    '--enable',
    'stdio',
    '--wit',
    'wasm/lnbits-extension.wit',
    '--world-name',
    'liverooms',
    '-o',
    'wasm/liverooms.wasm'
  ],
  {stdio: 'inherit', timeout: 600000}
)
await writeFile(
  'THIRD_PARTY_NOTICES.txt',
  'Live Rooms uses LNbits-provided Vue, Quasar and QRCode assets.\nThe WASM component embeds ComponentizeJS / StarlingMonkey / SpiderMonkey.\nComponentizeJS license:\n' +
    (await readFile(
      path.join(tools, '@bytecodealliance/componentize-js/LICENSE'),
      'utf8'
    )) +
    '\nSpiderMonkey: Mozilla Public License 2.0 — https://www.mozilla.org/MPL/2.0/\nSource: https://github.com/bytecodealliance/ComponentizeJS/tree/v0.23.0\nIroh source and licenses: https://github.com/n0-computer/iroh/tree/v1.3.0\n'
)
if (!process.argv.includes('--backend-only')) {
  await access('static/iroh/liverooms_transport.js')
  await access('static/iroh/liverooms_transport_bg.wasm')
}
console.log('Built Live Rooms component and browser assets.')
