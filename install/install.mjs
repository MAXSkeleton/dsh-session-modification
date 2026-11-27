#!/usr/bin/env node
/**
 * dsh-session-tools 安装器（纯 Node，Windows / macOS / Linux 通用）。
 *
 * 做两件事：
 *   1. 把插件目录复制到 `<profile>/node_modules/dsh-session-tools`；
 *   2. 把 `dsh-session-tools` 追加进 `<profile>/package.json` 的
 *      `dsh.profile.bundles`（去重），并备份原文件。
 *
 * 用法：
 *   node install/install.mjs                       # 自动找 profile
 *   node install/install.mjs --profile <profile>   # 指定 profile 目录
 *   node install/install.mjs --uninstall           # 卸载
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN = 'dsh-session-tools'
const here = path.dirname(fileURLToPath(import.meta.url))
const packageRoot = path.resolve(here, '..')

function parseArgs(argv) {
  const args = { profile: undefined, uninstall: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--uninstall' || arg === '-u') args.uninstall = true
    else if (arg === '--profile' || arg === '-p') args.profile = argv[++i]
    else if (arg.startsWith('--profile=')) args.profile = arg.slice('--profile='.length)
  }
  return args
}

function candidateProfiles() {
  const list = []
  if (process.env.DSH_PROFILE_DIR) list.push(process.env.DSH_PROFILE_DIR)
  const roots = []
  if (process.env.DSH_HOME) roots.push(process.env.DSH_HOME)
  roots.push(path.join(os.homedir(), '.dsh'))
  for (const root of roots) {
    list.push(path.join(root, 'profiles', process.env.DSH_PROFILE || 'desktop'))
    list.push(path.join(root, 'profiles', 'web'))
  }
  return list
}

function pickProfile(explicit) {
  if (explicit) return path.resolve(explicit)
  for (const candidate of candidateProfiles()) {
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate
  }
  throw new Error('cannot find a DSH profile directory; pass --profile <dir>')
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue
    const source = path.join(from, entry.name)
    const target = path.join(to, entry.name)
    if (entry.isDirectory()) copyDir(source, target)
    else if (entry.isFile()) fs.copyFileSync(source, target)
  }
}

function readManifest(profileDir) {
  // Windows 编辑器可能写入 UTF-8 BOM，JSON.parse 不接受。
  const text = fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8').replace(/^\uFEFF/, '')
  return JSON.parse(text)
}

/**
 * 删除已安装目录。若它是 junction / symlink（旧版本安装方式的残留），
 * 只断链，绝不跟进目标目录——否则可能把插件源码删掉。
 */
function removeInstalled(target) {
  let stat
  try {
    stat = fs.lstatSync(target)
  } catch {
    return
  }
  if (stat.isSymbolicLink()) fs.unlinkSync(target)
  else fs.rmSync(target, { recursive: true, force: true })
}

function writeManifest(profileDir, manifest) {
  const file = path.join(profileDir, 'package.json')
  const backup = file + '.dsh-session-tools.bak'
  if (fs.existsSync(backup)) fs.rmSync(backup, { force: true })
  fs.copyFileSync(file, backup)
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
}

function withBundles(manifest, bundles) {
  return { ...manifest, dsh: { ...(manifest.dsh ?? {}), profile: { ...(manifest.dsh?.profile ?? {}), bundles } } }
}

/**
 * 清掉 profile 补丁层里对本插件的禁用条目。
 *
 * profile 的 `cordis.patch.yml` 会在 bundle 层之后应用，里面一条
 * `- id: dsh-session-tools` + `disabled: true` 就会让宿主半完全不挂载
 * （客户端照旧加载，表现为菜单有/没有都不一定，而 HTTP 路由一定 404）。
 * 这里按行扫描、只删这一块，其余条目原样保留，并先备份。
 */
function clearDisablingPatch(profileDir) {
  const file = path.join(profileDir, 'cordis.patch.yml')
  if (!fs.existsSync(file)) return false
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  const lines = text.split(/\r?\n/)
  const kept = []
  let removed = 0

  for (let index = 0; index < lines.length; index += 1) {
    const head = /^-\s+id:\s*['"]?([^'"#\s]+)['"]?\s*(?:#.*)?$/.exec(lines[index])
    if (head === null || head[1] !== PLUGIN) {
      kept.push(lines[index])
      continue
    }
    const block = [lines[index]]
    let next = index + 1
    while (next < lines.length && !/^-\s/.test(lines[next])) {
      block.push(lines[next])
      next += 1
    }
    const disabled = block.some((line) => /^\s*disabled:\s*true\s*(?:#.*)?$/i.test(line))
      || block.some((line) => /^\s*enabled:\s*false\s*(?:#.*)?$/i.test(line))
    if (disabled) removed += 1
    else kept.push(...block)
    index = next - 1
  }

  if (removed === 0) return false
  fs.copyFileSync(file, file + '.dsh-session-tools.bak')
  const output = kept.join('\n').replace(/\n{3,}/g, '\n\n')
  fs.writeFileSync(file, output, 'utf8')
  return true
}

function install(profileDir) {
  const manifest = readManifest(profileDir)
  const target = path.join(profileDir, 'node_modules', PLUGIN)
  if (fs.existsSync(target)) removeInstalled(target)
  copyDir(packageRoot, target)

  const bundles = Array.isArray(manifest.dsh?.profile?.bundles) ? [...manifest.dsh.profile.bundles] : []
  if (!bundles.includes(PLUGIN)) bundles.push(PLUGIN)
  const deduped = bundles.filter((name, index) => bundles.indexOf(name) === index)
  writeManifest(profileDir, withBundles(manifest, deduped))

  console.log(`installed ${PLUGIN} -> ${target}`)
  console.log(`bundles (${deduped.length}): ${deduped.join(', ')}`)
  if (clearDisablingPatch(profileDir)) {
    console.log('removed a disabling entry for this plugin from profile cordis.patch.yml (backup kept)')
  }
  console.log('restart DSH completely, then open any sidebar session "..." menu.')
}

function uninstall(profileDir) {
  const target = path.join(profileDir, 'node_modules', PLUGIN)
  if (fs.existsSync(target)) removeInstalled(target)
  const manifest = readManifest(profileDir)
  const bundles = (manifest.dsh?.profile?.bundles ?? []).filter((name) => name !== PLUGIN)
  writeManifest(profileDir, withBundles(manifest, bundles))
  console.log(`removed ${PLUGIN} from ${profileDir}`)
  console.log('restart DSH to unload it.')
}

try {
  const args = parseArgs(process.argv.slice(2))
  const profileDir = pickProfile(args.profile)
  if (!fs.existsSync(path.join(profileDir, 'package.json'))) {
    throw new Error(`no package.json in profile ${profileDir}`)
  }
  if (args.uninstall) uninstall(profileDir)
  else install(profileDir)
} catch (error) {
  console.error('install failed:', error.message)
  process.exitCode = 1
}
