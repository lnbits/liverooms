import {mkdir, readFile, cp, access, rm} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
const config = JSON.parse(await readFile('config.json', 'utf8'))
await access('wasm/liverooms.wasm')
await access('static/iroh/liverooms_transport_bg.wasm')
const target = `dist/liverooms-${config.version}`
await rm(target, {recursive: true, force: true})
await mkdir(target, {recursive: true})
for (const entry of [
  'config.json',
  'README.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.txt',
  'docs',
  'broadcaster',
  'src',
  'transport/Cargo.toml',
  'transport/Cargo.lock',
  'transport/src',
  'wasm',
  'static',
  'storage',
  'ui/index.html'
])
  await cp(entry, `${target}/${entry}`, {recursive: true})
execFileSync('zip', ['-qr', `../liverooms-${config.version}.zip`, '.'], {
  cwd: target,
  stdio: 'inherit'
})
console.log(`Created dist/liverooms-${config.version}.zip`)
