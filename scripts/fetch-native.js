/**
 * Put CI's native prebuilds for every platform into native/prebuilds/: the merged artifact of the last successful `native`
 * workflow run on `main` (needs the GitHub CLI, logged in). What a release, or an app that vendors swarmwire for another
 * platform than the one it is built on, needs next to `npm run build:native` (this machine only).
 * `node scripts/fetch-native.js [branch]`
 *
 * Node-only dev tooling: it is not part of the package.
 */

import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const branch = process.argv[2] ?? 'main'
const gh = (/** @type {string[]} */ ...args) => execFileSync('gh', args, { cwd: root, encoding: 'utf8' }).trim()

const runs = JSON.parse(gh('run', 'list', '--workflow', 'native', '--branch', branch, '--status', 'success', '--limit', '1', '--json', 'databaseId,headSha'))
if (runs.length === 0) throw new Error(`no successful native run on ${branch}`)
const { databaseId: id, headSha: sha } = runs[0]

// into a folder of its own first: a failed download must not leave the prebuilds that were there gone
const out = path.join(root, 'native', 'prebuilds')
const fresh = out + '.new'
fs.rmSync(fresh, { recursive: true, force: true })
gh('run', 'download', String(id), '--name', 'native-prebuilds', '--dir', fresh)
fs.rmSync(out, { recursive: true, force: true })
fs.renameSync(fresh, out)
console.log(`native-prebuilds of ${branch} @ ${sha.slice(0, 7)} (run ${id}) → ${path.relative(process.cwd(), out)}`)
for (const platform of fs.readdirSync(out)) console.log('  ' + platform)
