'use strict'
const fs = require('node:fs/promises')
const path = require('node:path')
const { packager } = require('@electron/packager')
async function build() {
  const root = path.resolve(__dirname, '..')
  const probe = process.argv.includes('--probe')
  const stage = await fs.mkdtemp(path.join(root, 'artifacts/local/windows-20261118/stage-'))
  const pkg = require('../package.json')
  await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify({ name: 'pulsedesk', productName: 'PulseDesk', version: pkg.version, main: probe ? 'desktop/runtime-probe.cjs' : 'desktop/main.cjs' }))
  for (const entry of probe ? ['desktop/runtime-probe.cjs'] : ['desktop/main.cjs', 'desktop/preload.cjs', 'desktop/service.cjs', 'src', 'public', 'LICENSE']) {
    try { await fs.cp(path.join(root, entry), path.join(stage, entry), { recursive: true, errorOnExist: true }) } catch (error) { if (entry !== 'LICENSE' || error.code !== 'ENOENT') throw error }
  }
  const out = path.join(root, 'artifacts/local/windows-20261118', probe ? 'probe' : 'release', String(Date.now()))
  const results = await packager({ dir: stage, name: probe ? 'PulseDesk-Probe' : 'PulseDesk', executableName: probe ? 'PulseDesk-Probe' : 'PulseDesk', platform: 'win32', arch: 'x64', electronVersion: pkg.devDependencies.electron, out, overwrite: false, asar: true, prune: false, appVersion: pkg.version, appCopyright: 'PulseDesk', win32metadata: { ProductName: 'PulseDesk', FileDescription: 'PulseDesk — мониторинг HTTPS' } })
  if (!probe) await fs.writeFile(path.join(root, 'artifacts/local/windows-20261118/last-build.json'), JSON.stringify({ directory: results[0], exe: path.join(results[0], 'PulseDesk.exe'), version: pkg.version }, null, 2))
  console.log(JSON.stringify({ paths: results, version: pkg.version, arch: 'x64', signed: false }))
}
build().catch(error => { console.error(error); process.exitCode = 1 })
