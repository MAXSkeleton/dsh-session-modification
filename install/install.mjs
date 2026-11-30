#!/usr/bin/env node
/**
 * dsh-session-tools 安装器（纯 Node，Windows / macOS / Linux 通用）。
 *
 * 做三件事：
 *   1. 把插件源码放进 `<profile>/dsh-bundles/dsh-session-tools`（不进 node_modules，
 *      pnpm 清理依赖时不会把它当野目录删掉）；
 *   2. 在 `<profile>/package.json` 里登记 `"dsh-session-tools": "file:dsh-bundles/dsh-session-tools"`
 *      并追加进 `dsh.profile.bundles`（去重），原文件备份；
 *   3. 用 DSH 自带的 pnpm 跑一次 `pnpm install`，让 `node_modules` 里有可解析的入口。
 *
 * 用法：
 *   node install/install.mjs                       # 自动找 profile
 *   node install/install.mjs --profile <profile>   # 指定 profile 目录
 *   node install/install.mjs --uninstall           # 卸载
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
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

function dshPnpm() {
  // DSH 运行时自带 pnpm：<runtime>/dependencies/{node/bin/node.exe, pnpm/bin/pnpm.cjs}
  // 从 node.exe 往上找几层，避免不同版本目录深浅不一。
  let dir = path.dirname(process.execPath)
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = path.join(dir, 'pnpm', 'bin', 'pnpm.cjs')
    if (fs.existsSync(candidate)) return candidate
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

function runPnpmInstall(profileDir) {
  const pnpm = dshPnpm()
  if (pnpm === undefined) {
    console.warn('! 没找到 DSH 自带的 pnpm：请手动在 profile 目录执行 `pnpm install`，否则插件入口可能被下次依赖清理删掉。')
    return false
  }
  const result = spawnSync(process.execPath, [pnpm, 'install', '--prefer-offline', '--reporter=append-only'], {
    cwd: profileDir,
    stdio: 'inherit',
    env: { ...process.env, npm_config_confirm_modules_purge: 'false' }
  })
  if (result.status !== 0) {
    console.warn(`! pnpm install 未成功（退出码 ${result.status}）：插件源码已就位，必要时手动执行 pnpm install。`)
    return false
  }
  return true
}

function withDependency(manifest) {
  const dependencies = { ...(manifest.dependencies ?? {}) }
  dependencies[PLUGIN] = `file:dsh-bundles/${PLUGIN}`
  return { ...manifest, dependencies }
}

function withoutDependency(manifest) {
  const dependencies = { ...(manifest.dependencies ?? {}) }
  delete dependencies[PLUGIN]
  return { ...manifest, dependencies }
}

function install(profileDir) {
  const manifest = readManifest(profileDir)
  // 源码放在 profile 自己的 dsh-bundles/ 下，用 file: 依赖交给 pnpm 建入口：
  // 直接往 node_modules 里塞实体目录的话，下一次 pnpm install / prune 会把它当野目录删掉。
  const source = path.join(profileDir, 'dsh-bundles', PLUGIN)
  if (fs.existsSync(source)) fs.rmSync(source, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(source), { recursive: true })
  copyDir(packageRoot, source)

  const legacy = path.join(profileDir, 'node_modules', PLUGIN)
  if (fs.existsSync(legacy)) removeInstalled(legacy)

  const bundles = Array.isArray(manifest.dsh?.profile?.bundles) ? [...manifest.dsh.profile.bundles] : []
  if (!bundles.includes(PLUGIN)) bundles.push(PLUGIN)
  const deduped = bundles.filter((name, index) => bundles.indexOf(name) === index)
  writeManifest(profileDir, withDependency(withBundles(manifest, deduped)))

  console.log(`installed ${PLUGIN} -> ${source}`)
  console.log(`dependency: ${PLUGIN}@file:dsh-bundles/${PLUGIN}`)
  console.log(`bundles (${deduped.length}): ${deduped.join(', ')}`)
  if (clearDisablingPatch(profileDir)) {
    console.log('removed a disabling entry for this plugin from profile cordis.patch.yml (backup kept)')
  }
  runPnpmInstall(profileDir)
  console.log('restart DSH completely, then open any sidebar session "..." menu.')
}

function uninstall(profileDir) {
  const manifest = readManifest(profileDir)
  const source = path.join(profileDir, 'dsh-bundles', PLUGIN)
  if (fs.existsSync(source)) fs.rmSync(source, { recursive: true, force: true })
  const legacy = path.join(profileDir, 'node_modules', PLUGIN)
  if (fs.existsSync(legacy)) removeInstalled(legacy)
  const bundles = (manifest.dsh?.profile?.bundles ?? []).filter((name) => name !== PLUGIN)
  writeManifest(profileDir, withoutDependency(withBundles(manifest, bundles)))
  runPnpmInstall(profileDir)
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
