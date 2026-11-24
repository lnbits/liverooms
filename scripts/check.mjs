import {readdir, readFile} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
for (const directory of ['src', 'ui', 'broadcaster', 'scripts'])
  for (const file of await readdir(directory))
    if (/\.[cm]?js$/.test(file))
      execFileSync(process.execPath, ['--check', `${directory}/${file}`], {
        stdio: 'inherit'
      })
const config = JSON.parse(await readFile('config.json', 'utf8'))
if (
  config.permissions.some(
    p => p.id.includes('pay_invoice') || p.id === 'http.fetch'
  )
)
  throw Error('Unexpected payment spending or backend network permission.')
for (const route of config.api_routes)
  if (route.auth === 'public' && !route.ownerContext)
    throw Error('Public routes need owner context.')
if (config.wasm.exports.some(e => !e.sync))
  throw Error('All exports must share the owner lock.')
console.log('Source syntax and security-sensitive manifest checks passed.')
