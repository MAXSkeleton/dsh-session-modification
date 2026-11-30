/**
 * dsh-session-tools — host half.
 *
 * DSH 本体没有“删除会话”的入口（会话只能归档），本插件用一个 HTTP 路由补齐：
 *
 *   1. 删除会话：把会话目录移进回收站 `<dshHome>/trash-sessions/`（或彻底删除），
 *      再从 Workspace 记账里摘掉，并清掉归档/置顶集合里的残留 id；
 *   2. 调整会话位置：复用宿主 `Workspace.insertSessionBefore()` 写入持久的手动
 *      顺序（与侧栏拖拽同一套数据）；
 *   3. 自检：`GET /dsh-session-tools/api/health` 报告服务与目录解析结果。
 *
 * 所有路由都挂在 `/dsh-session-tools` 前缀下，同源 fetch 即可调用。
 * 设计上只在 `webServer` 上做硬依赖：workspaceRegistry、sessions 都在请求时
 * 惰性获取，服务缺失时返回可读的错误而不是让整个插件直接不挂载。
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

export const name = 'dsh-session-tools'
export const inject = []

const VERSION = '0.5.1'
const ROUTE_PREFIX = '/dsh-session-tools'
const MAX_BODY_BYTES = 64 * 1024
/** 会话 id 是单射转义后的路径段，只允许安全字符，绝不接受分隔符。 */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,199}$/
const MOVE_MODES = new Set(['top', 'bottom', 'up', 'down', 'index'])

function httpError(status, code, message) {
  const error = new Error(message)
  error.status = status
  error.code = code
  return error
}

/** 解析 dsh home：宿主解析器优先，其次 $DSH_HOME，最后 ~/.dsh。 */
function resolveHome(ctx) {
  try {
    const homePath = ctx.get('dshHomePath')
    if (typeof homePath === 'function') {
      const sessions = homePath('sessions')
      if (typeof sessions === 'string' && sessions.length > 0) return path.dirname(sessions)
    }
    const direct = ctx.get('dshHome')
    if (typeof direct === 'string' && direct.length > 0) return direct
  } catch {
    // 服务缺失时退回环境变量。
  }
  const envHome = (process.env.DSH_HOME || '').trim()
  if (envHome.length > 0) return envHome
  return path.join(os.homedir(), '.dsh')
}

function resolvePaths(ctx, options) {
  const dshHome = typeof options.dshHome === 'string' && options.dshHome.length > 0
    ? path.resolve(options.dshHome)
    : resolveHome(ctx)
  const root = typeof options.sessionsRoot === 'string' && options.sessionsRoot.length > 0
    ? path.resolve(options.sessionsRoot)
    : path.join(dshHome, 'sessions')
  const trashDir = typeof options.trashDir === 'string' && options.trashDir.length > 0
    ? path.resolve(options.trashDir)
    : path.join(path.dirname(root), 'trash-sessions')
  return { dshHome, sessionsRoot: root, trashDir }
}

/** 与 jsonl 后端一致的路径段转义：安全字符原样，其余 `~XXXX`。 */
function escapeSegment(raw) {
  let out = ''
  for (const ch of raw) {
    if (/[A-Za-z0-9._-]/.test(ch)) {
      out += ch
      continue
    }
    const cp = ch.codePointAt(0)
    if (cp <= 0xffff) {
      out += '~' + cp.toString(16).toUpperCase().padStart(4, '0')
      continue
    }
    const high = Math.floor((cp - 0x10000) / 0x400) + 0xd800
    const low = ((cp - 0x10000) % 0x400) + 0xdc00
    out += '~' + high.toString(16).toUpperCase().padStart(4, '0')
    out += '~' + low.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/**
 * 与 jsonl 后端一致的“项目目录名”算法（也就是会话文件所在的一级目录）：
 * 分隔符折叠成 `-`，安全字符原样，其余 `~XXXX`，最后包成 `--…--`。
 */
function projectKey(cwd) {
  let readable = ''
  for (const ch of String(cwd)) {
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!readable.endsWith('-')) readable += '-'
      continue
    }
    if (ch === '~' || !/[A-Za-z0-9._-]/.test(ch)) {
      const cp = ch.codePointAt(0)
      if (cp <= 0xffff) {
        readable += '~' + cp.toString(16).toUpperCase().padStart(4, '0')
      } else {
        const high = Math.floor((cp - 0x10000) / 0x400) + 0xd800
        const low = ((cp - 0x10000) % 0x400) + 0xdc00
        readable += '~' + high.toString(16).toUpperCase().padStart(4, '0')
        readable += '~' + low.toString(16).toUpperCase().padStart(4, '0')
      }
      continue
    }
    readable += ch
  }
  const body = readable.replace(/^-+/, '').slice(0, 251)
  return '--' + (body.length > 0 ? body : 'root') + '--'
}

/**
 * 在会话根目录下逐个项目目录寻找该会话的目录。
 * 目录名就是 `encodeSegment(sessionId)`；历史版本里也出现过 `session-<id>`，
 * 所以两种拼法都试，并用日志头里的 id 做最终确认。
 */
async function locateSessionDir(root, sessionId) {
  const names = new Set([
    sessionId,
    escapeSegment(sessionId),
    'session-' + sessionId,
    'session-' + escapeSegment(sessionId)
  ])
  let projects
  try {
    projects = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return undefined
  }
  const candidates = []
  for (const project of projects) {
    if (!project.isDirectory()) continue
    for (const name of names) {
      const candidate = path.join(root, project.name, name)
      try {
        const stat = await fs.stat(candidate)
        if (stat.isDirectory()) candidates.push(candidate)
      } catch {
        // 下一个候选。
      }
    }
  }
  for (const candidate of candidates) {
    const header = await readSessionHeaderFromDir(candidate)
    if (header !== undefined && header.id === sessionId) return candidate
  }
  return candidates[0]
}

/** 找到会话目录里的日志文件名（`session.vN.jsonl[.zstd]`，取版本号最大的）。 */
async function findSessionLog(dir) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return undefined
  }
  const logs = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const match = /^session\.v(\d+)\.jsonl(\.zstd)?$/.exec(entry.name)
    if (match === null) continue
    logs.push({ name: entry.name, format: Number(match[1]), compressed: match[2] !== undefined })
  }
  if (logs.length === 0) return undefined
  logs.sort((left, right) => right.format - left.format)
  return logs[0]
}

/** 读会话日志的头行（不压缩或 zstd 压缩都支持），解析失败返回 undefined。 */
async function readSessionHeaderFromDir(dir) {
  const log = await findSessionLog(dir)
  if (log === undefined) return undefined
  try {
    const raw = await fs.readFile(path.join(dir, log.name))
    const text = log.compressed ? decodeZstd(raw) : raw.toString('utf8')
    const line = text.slice(0, text.indexOf('\n') === -1 ? undefined : text.indexOf('\n'))
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

function zstdAvailable() {
  return typeof zlib.zstdDecompressSync === 'function' && typeof zlib.zstdCompressSync === 'function'
}

const ZSTD_MAGIC = 0xfd2fb528
const ZSTD_SKIPPABLE_MASK = 0xfffffff0
const ZSTD_SKIPPABLE_MAGIC = 0x184d2a50

/**
 * 量出一个 zstd 帧的结束位置（帧魔数已在 `start` 处）。结构不完整、块类型保留
 * （3）或长度对不上时返回 undefined。
 */
function measureZstdFrame(buffer, start) {
  let pos = start + 4
  if (pos >= buffer.length) return undefined
  const descriptor = buffer[pos]
  pos += 1
  const contentSizeFlag = descriptor >> 6
  const singleSegment = ((descriptor >> 5) & 1) === 1
  const hasChecksum = ((descriptor >> 2) & 1) === 1
  const dictionaryIdFlag = descriptor & 3
  if (!singleSegment) {
    if (pos >= buffer.length) return undefined
    pos += 1
  }
  pos += [0, 1, 2, 4][dictionaryIdFlag]
  const contentSizeSize = (singleSegment ? [1, 2, 4, 8] : [0, 2, 4, 8])[contentSizeFlag]
  let contentSize
  if (contentSizeSize > 0) {
    if (pos + contentSizeSize > buffer.length) return undefined
    if (contentSizeSize === 1) contentSize = buffer[pos]
    else if (contentSizeSize === 2) contentSize = buffer.readUInt16LE(pos)
    else if (contentSizeSize === 4) contentSize = buffer.readUInt32LE(pos)
    else contentSize = Number(buffer.readBigUInt64LE(pos))
    // 单段帧的 2 字节 FCS 存的是「大小 - 256」（256..65791 用 2 字节表示）。
    if (singleSegment && contentSizeSize === 2) contentSize += 256
    pos += contentSizeSize
  }
  for (;;) {
    if (pos + 3 > buffer.length) return undefined
    const blockHeader = buffer[pos] | (buffer[pos + 1] << 8) | (buffer[pos + 2] << 16)
    pos += 3
    const last = (blockHeader & 1) === 1
    const type = (blockHeader >> 1) & 3
    const size = blockHeader >> 3
    if (type === 0 || type === 2) pos += size
    else if (type === 1) pos += 1
    else return undefined
    if (pos > buffer.length) return undefined
    if (last) break
  }
  if (hasChecksum) pos += 4
  if (pos > buffer.length) return undefined
  return { end: pos, contentSize }
}

/**
 * 扫出整条日志里的全部 zstd 帧。DSH 的会话日志是**多帧拼接**的（每次追加一个
 * 帧），一次性 `zstdDecompressSync` 只会解出第一帧，所以必须先找出帧边界。
 */
function scanZstdFrames(buffer) {
  const frames = []
  let pos = 0
  while (pos + 4 <= buffer.length) {
    const magic = buffer.readUInt32LE(pos)
    if (magic === ZSTD_MAGIC) {
      const frame = measureZstdFrame(buffer, pos)
      if (frame === undefined) return undefined
      frames.push({ start: pos, end: frame.end, contentSize: frame.contentSize })
      pos = frame.end
      continue
    }
    if ((magic & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_MAGIC) {
      if (pos + 8 > buffer.length) return undefined
      const skipEnd = pos + 8 + buffer.readUInt32LE(pos + 4)
      if (skipEnd > buffer.length) return undefined
      pos = skipEnd
      continue
    }
    return undefined
  }
  if (pos !== buffer.length) return undefined
  return frames
}

/** 逐帧解码整条日志（多帧拼接也能完整解出），失败时抛 `session/zstd-invalid`。 */
function decodeZstd(buffer) {
  if (!zstdAvailable()) {
    throw httpError(501, 'session/zstd-unsupported', 'this runtime has no zstd support, so compressed session logs cannot be rewritten')
  }
  const frames = scanZstdFrames(buffer)
  if (frames === undefined || frames.length === 0) {
    throw httpError(500, 'session/zstd-invalid', 'session log is not a readable sequence of Zstandard frames')
  }
  const parts = []
  for (const frame of frames) {
    let decoded
    try {
      decoded = zlib.zstdDecompressSync(buffer.subarray(frame.start, frame.end))
    } catch {
      throw httpError(500, 'session/zstd-invalid', `Zstandard frame at byte ${frame.start} failed to decode`)
    }
    if (frame.contentSize !== undefined && decoded.length !== frame.contentSize) {
      throw httpError(500, 'session/zstd-invalid', `Zstandard frame at byte ${frame.start} decoded to ${decoded.length} bytes but declares ${frame.contentSize}`)
    }
    parts.push(decoded)
  }
  return Buffer.concat(parts).toString('utf8')
}

/**
 * 编码一条会话日志。DSH 的读取器要求**第一帧恰好是一整行头**（含换行），
 * 其余记录才逐帧喂给 JSONL 扫描器，所以这里固定产出两帧：头帧 + 正文帧。
 */
function encodeZstd(text) {
  if (!zstdAvailable()) {
    throw httpError(501, 'session/zstd-unsupported', 'this runtime has no zstd support, so compressed session logs cannot be rewritten')
  }
  const breakIndex = text.indexOf('\n')
  if (breakIndex === -1) {
    throw httpError(500, 'session/corrupt-header', 'session log text has no header line')
  }
  const headerFrame = zlib.zstdCompressSync(Buffer.from(text.slice(0, breakIndex + 1), 'utf8'))
  const body = text.slice(breakIndex + 1)
  if (body.length === 0) return headerFrame
  return Buffer.concat([headerFrame, zlib.zstdCompressSync(Buffer.from(body, 'utf8'))])
}

function sessionsOf(ctx) {
  try {
    return ctx.get('sessions')
  } catch {
    return undefined
  }
}

function registryOf(ctx) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined || registry === null) {
    throw httpError(503, 'workspace/unavailable', 'the workspace registry service is not available in this app')
  }
  return registry
}

/** 找到记账了该会话的 workspace（可按 id 限定）。 */
function findWorkspace(registry, sessionId, workspaceId) {
  const all = typeof registry.list === 'function' ? registry.list() : []
  for (const workspace of all) {
    if (workspaceId !== undefined && workspace.id !== workspaceId) continue
    let ids
    try {
      ids = workspace.sessionIds
    } catch {
      continue
    }
    if (Array.isArray(ids) && ids.includes(sessionId)) return workspace
  }
  return undefined
}

/** 会话仍然“活着”（在本进程里被打开）时拒绝删除。 */
function isLive(ctx, sessionId) {
  const sessions = sessionsOf(ctx)
  if (sessions === undefined || sessions === null) return false
  try {
    if (typeof sessions.get === 'function' && sessions.get(sessionId) !== undefined) return true
    if (typeof sessions.list === 'function') {
      const all = sessions.list()
      if (Array.isArray(all)) {
        return all.some((session) => session !== null && typeof session === 'object' && session.id === sessionId)
      }
    }
  } catch {
    // 查询失败按“不活跃”处理，真正的占用会在写盘阶段暴露。
  }
  return false
}

function sendJson(response, status, body) {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text)
  })
  response.end(text)
}

async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw httpError(413, 'request/too-large', 'request body is too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text.length === 0) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw httpError(400, 'request/invalid-json', 'request body is not valid JSON')
  }
}

function requireSessionId(body) {
  const sessionId = body === null || typeof body !== 'object' ? undefined : body.sessionId
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
    throw httpError(400, 'request/invalid-session-id', 'sessionId is missing or not a plain session id')
  }
  return sessionId
}

/** 排队任务的待办文件：放在 home 下，重启后仍然有效。 */
function pendingFilePath(sessionsRoot, kind) {
  return path.join(path.dirname(sessionsRoot), 'session-tools', kind + '.json')
}

async function readPendingFile(sessionsRoot, kind) {
  try {
    const text = await fs.readFile(pendingFilePath(sessionsRoot, kind), 'utf8')
    const parsed = JSON.parse(text)
    return Array.isArray(parsed?.items) ? parsed.items : []
  } catch {
    return []
  }
}

async function writePendingFile(sessionsRoot, kind, items) {
  const file = pendingFilePath(sessionsRoot, kind)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temp = file + '.tmp'
  await fs.writeFile(temp, JSON.stringify({ version: 1, items }, null, 2), 'utf8')
  await fs.rename(temp, file)
}

function readPendingDeletes(sessionsRoot) {
  return readPendingFile(sessionsRoot, 'pending-deletes')
}

function writePendingDeletes(sessionsRoot, items) {
  return writePendingFile(sessionsRoot, 'pending-deletes', items)
}

function readPendingMoves(sessionsRoot) {
  return readPendingFile(sessionsRoot, 'pending-moves')
}

function writePendingMoves(sessionsRoot, items) {
  return writePendingFile(sessionsRoot, 'pending-moves', items)
}

/** 轮询等待宿主释放会话（关闭、刷新或重启后变冷）。 */
async function waitForRelease(ctx, sessionId, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!isLive(ctx, sessionId)) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
}

/** 把会话目录移进回收站或彻底删除；返回被移动到的位置。 */
async function removeSessionDir(services, sessionId, permanent) {
  const { sessionsRoot, trashDir } = services
  const dir = await locateSessionDir(sessionsRoot, sessionId)
  if (dir === undefined) return { dir: undefined, movedTo: undefined }
  if (permanent) {
    await fs.rm(dir, { recursive: true, force: true })
    return { dir, movedTo: undefined }
  }
  await fs.mkdir(trashDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = path.join(trashDir, stamp + '-' + sessionId)
  await fs.rename(dir, target)
  return { dir, movedTo: target }
}

/** 删除/搬进回收站时清掉归档与置顶标记，否则会话在列表里仍然是隐藏或置顶状态。 */
async function clearSessionFlags(ctx, sessionId) {
  const registry = registryOf(ctx)
  for (const forget of ['unarchiveSession', 'unpinSession']) {
    try {
      await registry[forget](sessionId)
    } catch {
      // 集合里没有它是常态。
    }
  }
}

/** 从记账里摘掉一个会话（幂等）。 */async function forgetSession(ctx, sessionId, workspaceId) {
  const registry = registryOf(ctx)
  const workspace = findWorkspace(registry, sessionId, workspaceId)
  if (workspace !== undefined && typeof workspace.detachSession === 'function') {
    await workspace.detachSession(sessionId)
  }
  for (const forget of ['unarchiveSession', 'unpinSession']) {
    try {
      await registry[forget](sessionId)
    } catch {
      // 集合里没有它是常态。
    }
  }
  return workspace
}

const RECYCLE_TITLE = '回收站'

/** 只查找、不创建“回收站”工作区。 */
async function findRecycleWorkspace(services) {
  const registry = registryOf(services.ctx)
  const home = services.dshHome ?? resolveHome(services.ctx)
  const target = path.join(home, 'recycle-bin')
  const list = typeof registry.list === 'function' ? registry.list() : []
  return list.find((workspace) => workspace.title === RECYCLE_TITLE)
    ?? list.find((workspace) => typeof workspace.path === 'string' && path.resolve(workspace.path) === path.resolve(target))
    ?? null
}

/**
 * 找到（或创建）“回收站”工作区。
 * 删除会话 = 把它搬到这个工作区；从回收站里再搬出去 = 取消删除。
 */
async function ensureRecycleWorkspace(ctx, services) {
  const servicesWithCtx = services.ctx === ctx ? services : { ...services, ctx }
  const found = await findRecycleWorkspace(servicesWithCtx)
  if (found !== null) return found
  const registry = registryOf(ctx)
  const home = services.dshHome ?? resolveHome(ctx)
  const target = path.join(home, 'recycle-bin')
  await fs.mkdir(target, { recursive: true })
  return await registry.create(target, RECYCLE_TITLE)
}

/**
 * 清空回收站：把回收站工作区里的会话彻底删除（日志目录 + 记账 + 队列）。
 *
 * 触发点是**宿主启动**（并且每个进程只跑一次），对应用户要的语义：
 * “退出软件后自动删除”——退出前躺在回收站里的东西，下次打开时就不在了。
 * 还开着的会话会跳过，留到下一次启动再删。
 */
async function purgeRecycleBin(services) {
  const recycle = await findRecycleWorkspace(services)
  if (recycle === null) return { ok: true, purged: [], skipped: [] }
  const ids = Array.isArray(recycle.sessionIds) ? [...recycle.sessionIds] : []
  const purged = []
  const skipped = []
  for (const sessionId of ids) {
    if (!SESSION_ID_RE.test(sessionId)) continue
    if (isLive(services.ctx, sessionId)) {
      skipped.push(sessionId)
      continue
    }
    try {
      await removeSessionDir(services, sessionId, true)
      await forgetSession(services.ctx, sessionId, recycle.id)
      purged.push(sessionId)
    } catch (error) {
      skipped.push(sessionId)
      console.error('[dsh-session-tools] purge failed:', sessionId, error)
    }
  }
  if (purged.length > 0) {
    const items = await readPendingDeletes(services.sessionsRoot)
    const next = items.filter((item) => !purged.includes(item.sessionId))
    if (next.length !== items.length) await writePendingDeletes(services.sessionsRoot, next)
    console.log('[dsh-session-tools] purged ' + purged.length + ' recycled session(s)')
  }
  return { ok: true, purged, skipped }
}

/** 启动时 registry 可能还没就绪：最多重试 ~40 秒。 */
async function purgeRecycleBinWhenReady(services, attempts = 20) {
  for (let index = 0; index < attempts; index += 1) {
    try {
      if (registryOf(services.ctx) !== undefined) return await purgeRecycleBin(services)
    } catch {
      // 服务未就绪，等下一轮。
    }
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  return { ok: false, purged: [], skipped: [] }
}

/** 每个进程只清一次：热加载重挂路由时不能顺手把回收站再清一遍。 */
function claimStartupPurge() {
  if (globalThis.__DSH_SESSION_TOOLS_PURGED__ === true) return false
  globalThis.__DSH_SESSION_TOOLS_PURGED__ = true
  return true
}

/** 会话还开着时不能动它的文件，于是先“记账层删掉”，把文件清理记进队列；
 * 后台每次轮询到该会话已经关闭（或进程重启后从没被打开）再真正落盘删。
 */
async function queueSessionDelete(services, sessionId, permanent, workspace, registry) {
  const { ctx, sessionsRoot } = services
  // 先停掉可能正在跑的回合，让宿主尽快释放它：归档 + stopActivity 是宿主自带的停止信号。
  try {
    if (typeof registry.archiveSession === 'function') {
      await registry.archiveSession(sessionId, { stopActivity: true })
    }
  } catch {
    // 归档失败不影响排队；真正删文件前还会再看一次活跃状态。
  }
  await forgetSession(ctx, sessionId, workspace === undefined ? undefined : workspace.id)
  const items = await readPendingDeletes(sessionsRoot)
  const next = items.filter((item) => item.sessionId !== sessionId)
  next.push({ sessionId, permanent: permanent === true, workspaceId: workspace === undefined ? undefined : workspace.id, requestedAt: Date.now() })
  await writePendingDeletes(sessionsRoot, next)
  return {
    ok: true,
    queued: true,
    sessionId,
    workspaceId: workspace === undefined ? undefined : workspace.id,
    sessionDir: await locateSessionDir(sessionsRoot, sessionId),
    permanent: permanent === true
  }
}

/** 记录一次“待删”：目标工作区是回收站。 */
async function markPendingDelete(services, sessionId, recycleId, sourceWorkspaceId) {
  const { sessionsRoot } = services
  const items = await readPendingDeletes(sessionsRoot)
  const next = items.filter((item) => item.sessionId !== sessionId)
  next.push({ sessionId, recycleId, sourceWorkspaceId, state: 'pending', requestedAt: Date.now() })
  await writePendingDeletes(sessionsRoot, next)
}

async function removePendingDelete(services, sessionId) {
  const { sessionsRoot } = services
  const items = await readPendingDeletes(sessionsRoot)
  const next = items.filter((item) => item.sessionId !== sessionId)
  if (next.length !== items.length) await writePendingDeletes(sessionsRoot, next)
}

/**
 * 后台把待删会话搬进回收站。
 * 已经不在回收站的会话（用户把它搬去别的工作区）= 取消删除，直接从队列里移除。
 */
async function sweepPendingDeletes(services) {
  const { ctx, sessionsRoot } = services
  const items = await readPendingDeletes(sessionsRoot)
  if (items.length === 0) return { remaining: 0, moved: [], cancelled: [] }
  const registry = registryOf(ctx)
  const keep = []
  const moved = []
  const cancelled = []
  for (const item of items) {
    if (typeof item?.sessionId !== 'string' || !SESSION_ID_RE.test(item.sessionId)) continue
    if (typeof item.recycleId !== 'string' || item.recycleId.length === 0) {
      const recycle = await ensureRecycleWorkspace(ctx, services)
      item.recycleId = recycle.id
    }
    const workspace = findWorkspace(registry, item.sessionId)
    if (workspace === undefined) continue
    if (workspace.id === item.recycleId) {
      keep.push(item.state === 'in-trash' ? item : { ...item, state: 'in-trash' })
      continue
    }
    if (item.state === 'in-trash' || (item.sourceWorkspaceId !== undefined && workspace.id !== item.sourceWorkspaceId)) {
      cancelled.push(item.sessionId)
      continue
    }
    if (isLive(ctx, item.sessionId)) {
      keep.push(item)
      continue
    }
    try {
      await performWorkspaceMove(services, { sessionId: item.sessionId, workspaceId: item.recycleId })
      keep.push({ ...item, state: 'in-trash' })
      moved.push(item.sessionId)
    } catch {
      keep.push(item)
    }
  }
  const changed = keep.length !== items.length || keep.some((item, index) => item.state !== items[index].state)
  if (changed) await writePendingDeletes(sessionsRoot, keep)
  return { remaining: keep.length, moved, cancelled }
}

/**
 * 删除一个会话 = 把它搬进「回收站」工作区。
 * 从回收站里再搬出去，就视为取消删除（见 `sweepPendingDeletes`）。
 * `permanent: true` 才会真正删文件。
 * @param services - `{ ctx, dshHome, sessionsRoot, trashDir }`
 * @param body - `{ sessionId, permanent?, workspaceId? }`
 */
async function deleteSession(services, body) {
  const { ctx, sessionsRoot } = services
  const sessionId = requireSessionId(body)
  const registry = registryOf(ctx)
  const workspace = findWorkspace(registry, sessionId, body.workspaceId)
  if (workspace === undefined) {
    throw httpError(404, 'session/not-accounted', `session '${sessionId}' is not accounted by any workspace`)
  }
  if (body.permanent === true) {
    const { dir, movedTo } = await removeSessionDir(services, sessionId, true)
    await forgetSession(ctx, sessionId, workspace.id)
    await removePendingDelete(services, sessionId)
    return {
      ok: true,
      sessionId,
      workspaceId: workspace.id,
      sessionDir: dir,
      trashedTo: movedTo,
      permanent: true
    }
  }
  const recycle = await ensureRecycleWorkspace(ctx, services)
  if (workspace.id === recycle.id) {
    return { ok: true, sessionId, workspaceId: recycle.id, alreadyInRecycle: true }
  }
  await clearSessionFlags(ctx, sessionId)
  await markPendingDelete(services, sessionId, recycle.id, workspace.id)
  if (isLive(ctx, sessionId)) {
    try {
      if (typeof registry.archiveSession === 'function') {
        await registry.archiveSession(sessionId, { stopActivity: true })
      }
    } catch {
      // 停止失败不影响排队。
    }
    return { ok: true, queued: true, sessionId, workspaceId: recycle.id, recycleWorkspaceId: recycle.id }
  }
  try {
    const result = await performWorkspaceMove(services, { sessionId, workspaceId: recycle.id })
    const items = await readPendingDeletes(sessionsRoot)
    await writePendingDeletes(sessionsRoot, items.map((item) => item.sessionId === sessionId
      ? { ...item, state: 'in-trash' }
      : item))
    return {
      ok: true,
      queued: false,
      sessionId,
      workspaceId: recycle.id,
      recycleWorkspaceId: recycle.id,
      sessionDir: result.sessionDir
    }
  } catch {
    // 搬迁失败（比如会话仍被占用）就先排队，后台稍后重试。
    return { ok: true, queued: true, sessionId, workspaceId: recycle.id, recycleWorkspaceId: recycle.id }
  }
}

/** 计算把会话移动到目标下标后，应作为 `insertSessionBefore` 的锚点。 */
function anchorFor(order, sessionId, target) {
  const without = order.filter((id) => id !== sessionId)
  if (without.length === 0) return undefined
  const clamped = Math.max(0, Math.min(target, without.length))
  return clamped >= without.length ? undefined : without[clamped]
}

async function moveSession(services, body) {
  const { ctx } = services
  const sessionId = requireSessionId(body)
  const mode = typeof body.mode === 'string' ? body.mode : 'up'
  if (!MOVE_MODES.has(mode)) throw httpError(400, 'request/invalid-mode', `unsupported mode '${mode}'`)
  const registry = registryOf(ctx)
  const workspace = findWorkspace(registry, sessionId, body.workspaceId)
  if (workspace === undefined) {
    throw httpError(404, 'session/not-accounted', `session '${sessionId}' is not accounted by any workspace`)
  }
  const order = [...workspace.sessionIds]
  const index = order.indexOf(sessionId)
  if (index < 0) {
    throw httpError(404, 'session/not-accounted', `session '${sessionId}' is not in the account order of workspace '${workspace.id}'`)
  }
  const lastIndex = order.length - 1
  let target
  if (mode === 'top') target = 0
  else if (mode === 'bottom') target = lastIndex
  else if (mode === 'up') target = index - 1
  else if (mode === 'down') target = index + 1
  else target = Number.isInteger(body.index) ? body.index : index
  target = Math.max(0, Math.min(target, lastIndex))
  if (target === index) {
    return { ok: true, sessionId, workspaceId: workspace.id, changed: false, sessionIds: order }
  }
  await workspace.insertSessionBefore(sessionId, anchorFor(order, sessionId, target))
  return {
    ok: true,
    sessionId,
    workspaceId: workspace.id,
    changed: true,
    sessionIds: [...workspace.sessionIds]
  }
}

/** 把目录里的其它文件（附件、元数据）复制到新目录；日志本身另行写入。 */
async function copyOtherEntries(sourceDir, destDir, skipName) {
  const entries = await fs.readdir(sourceDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === skipName) continue
    const from = path.join(sourceDir, entry.name)
    const to = path.join(destDir, entry.name)
    if (entry.isDirectory()) {
      await fs.mkdir(to, { recursive: true })
      await copyOtherEntries(from, to, '\u0000')
    } else if (entry.isFile()) {
      await fs.copyFile(from, to)
    }
  }
}

/**
 * 输入校验 + 真正的搬迁（不做活跃检查）。
 * @param services - `{ ctx, sessionsRoot, trashDir }`
 * @param body - `{ sessionId, workspaceId }`
 */
async function performWorkspaceMove(services, body) {
  const { ctx, sessionsRoot, trashDir } = services
  const sessionId = requireSessionId(body)
  const workspaceId = body !== null && typeof body === 'object' ? body.workspaceId : undefined
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
    throw httpError(400, 'request/invalid-workspace-id', 'workspaceId is required')
  }
  const registry = registryOf(ctx)
  const workspaces = typeof registry.list === 'function' ? registry.list() : []
  const target = workspaces.find((workspace) => workspace.id === workspaceId)
  if (target === undefined) {
    throw httpError(404, 'workspace/not-found', `workspace '${workspaceId}' does not exist`)
  }
  const source = findWorkspace(registry, sessionId, undefined)
  if (source !== undefined && source.id === target.id) {
    return { ok: true, changed: false, sessionId, fromWorkspaceId: source.id, toWorkspaceId: target.id }
  }
  const dir = await locateSessionDir(sessionsRoot, sessionId)
  if (dir === undefined) {
    throw httpError(404, 'session/not-found', `session '${sessionId}' has no directory under '${sessionsRoot}'`)
  }
  const log = await findSessionLog(dir)
  if (log === undefined) {
    throw httpError(404, 'session/not-found', `session '${sessionId}' has no session log in '${dir}'`)
  }
  const raw = await fs.readFile(path.join(dir, log.name))
  const text = log.compressed ? decodeZstd(raw) : raw.toString('utf8')
  const breakIndex = text.indexOf('\n')
  const headerLine = breakIndex === -1 ? text : text.slice(0, breakIndex)
  const rest = breakIndex === -1 ? '' : text.slice(breakIndex)
  let header
  try {
    header = JSON.parse(headerLine)
  } catch {
    throw httpError(500, 'session/corrupt-header', `session '${sessionId}' has an unreadable header line`)
  }
  if (header === null || typeof header !== 'object' || header.id !== sessionId) {
    throw httpError(409, 'session/mismatch', `directory '${dir}' does not hold session '${sessionId}'`)
  }
  let targetPath
  try {
    targetPath = await fs.realpath(target.path)
  } catch {
    throw httpError(409, 'workspace/path-missing', `workspace '${target.id}' directory '${target.path}' does not exist`)
  }
  const nextHeader = { ...header, cwd: targetPath }
  const nextText = JSON.stringify(nextHeader) + rest
  const nextBuffer = log.compressed ? encodeZstd(nextText) : Buffer.from(nextText, 'utf8')

  const destDir = path.join(sessionsRoot, projectKey(targetPath), path.basename(dir))
  if (path.resolve(destDir) === path.resolve(dir)) {
    throw httpError(409, 'session/same-location', 'the session directory already sits in the target project folder')
  }
  await fs.rm(destDir, { recursive: true, force: true })
  await fs.mkdir(destDir, { recursive: true })
  const temp = path.join(destDir, log.name + '.tmp-' + process.pid)
  await fs.writeFile(temp, nextBuffer)
  await copyOtherEntries(dir, destDir, log.name)
  const written = path.join(destDir, log.name)
  await fs.rename(temp, written)

  // 搬迁前先校验写出的日志能完整读回：多帧会话日志曾经被截断过，宁可失败也不删源目录。
  let verifyText
  let headerFrameOk = false
  try {
    const verifyRaw = await fs.readFile(written)
    verifyText = log.compressed ? decodeZstd(verifyRaw) : verifyRaw.toString('utf8')
    if (log.compressed) {
      const frames = scanZstdFrames(verifyRaw)
      const first = frames === undefined || frames.length === 0
        ? undefined
        : zlib.zstdDecompressSync(verifyRaw.subarray(frames[0].start, frames[0].end))
      // 宿主读取器要求第一帧恰好是一整行头（以换行结尾）。
      headerFrameOk = first !== undefined && first.length > 0
        && first[first.length - 1] === 0x0a && first.indexOf(0x0a) === first.length - 1
    } else {
      headerFrameOk = true
    }
  } catch {
    verifyText = undefined
  }
  if (verifyText !== nextText || !headerFrameOk) {
    await fs.rm(destDir, { recursive: true, force: true })
    throw httpError(500, 'session/verify-failed', 'the relocated session log did not read back byte-for-byte; the original directory was left untouched')
  }

  // 源目录删除前把原件备份进回收站目录，任何后续问题都能人工找回。
  let backup
  if (typeof trashDir === 'string' && trashDir.length > 0) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    backup = path.join(trashDir, stamp + '-' + sessionId)
    await fs.mkdir(backup, { recursive: true })
    await fs.copyFile(path.join(dir, log.name), path.join(backup, log.name))
  }
  await fs.rm(dir, { recursive: true, force: true })

  if (source !== undefined && typeof source.detachSession === 'function') {
    await source.detachSession(sessionId)
  }
  // registry 的头缓存是启动时建的，移动后必须让它重读；重读仍拿到旧头时直接改记账。
  try {
    if (registry.headers !== undefined && typeof registry.headers.delete === 'function') {
      registry.headers.delete(sessionId)
    }
    await target.attachSession(sessionId)
  } catch {
    if (registry.host !== undefined && typeof registry.host.rememberSessionPath === 'function') {
      registry.host.rememberSessionPath(sessionId, targetPath)
    }
    await target.mutate((record) => record.sessionIds.includes(sessionId)
      ? record
      : { ...record, sessionIds: [...record.sessionIds, sessionId] })
  }
  return {
    ok: true,
    changed: true,
    sessionId,
    fromWorkspaceId: source === undefined ? undefined : source.id,
    toWorkspaceId: target.id,
    cwd: targetPath,
    sessionDir: destDir,
    backup
  }
}

/** 会话还开着时，把搬迁排进队列，等它关闭后由后台自动完成。 */
async function queueSessionMove(services, sessionId, workspaceId) {
  const { sessionsRoot } = services
  const items = await readPendingMoves(sessionsRoot)
  const next = items.filter((item) => item.sessionId !== sessionId)
  next.push({ sessionId, workspaceId, requestedAt: Date.now() })
  await writePendingMoves(sessionsRoot, next)
  return { ok: true, queued: true, sessionId, toWorkspaceId: workspaceId }
}

/** 后台把已经关闭的排队会话真正搬过去。 */
async function sweepPendingMoves(services) {
  const { ctx, sessionsRoot } = services
  const items = await readPendingMoves(sessionsRoot)
  if (items.length === 0) return { remaining: 0, moved: [] }
  const keep = []
  const moved = []
  for (const item of items) {
    if (typeof item?.sessionId !== 'string' || !SESSION_ID_RE.test(item.sessionId)) continue
    if (typeof item.workspaceId !== 'string' || item.workspaceId.length === 0) continue
    if (isLive(ctx, item.sessionId)) {
      keep.push(item)
      continue
    }
    try {
      await performWorkspaceMove(services, { sessionId: item.sessionId, workspaceId: item.workspaceId })
      moved.push(item.sessionId)
    } catch {
      keep.push(item)
    }
  }
  if (keep.length !== items.length) await writePendingMoves(sessionsRoot, keep)
  return { remaining: keep.length, moved }
}

/**
 * 把一个会话移动到另一个工作区：会话的 `cwd`（头行里的工作目录）改成目标
 * 工作区的目录，日志按新的项目目录名搬过去，再从记账里换一个 Workspace。
 * 归档/置顶集合不动——它们只跟 session id 有关。
 *
 * 会话还开着时：先发归档 + 停跑信号，等宿主释放（最多 6 秒）；仍不释放就排队，
 * 后台在它关闭后自动完成，因此调用方永远不会被 409 挡住。
 */
async function moveToWorkspace(services, body) {
  const { ctx } = services
  const sessionId = requireSessionId(body)
  const workspaceId = body !== null && typeof body === 'object' ? body.workspaceId : undefined
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
    throw httpError(400, 'request/invalid-workspace-id', 'workspaceId is required')
  }
  if (isLive(ctx, sessionId)) {
    try {
      const registry = registryOf(ctx)
      if (typeof registry.archiveSession === 'function') {
        await registry.archiveSession(sessionId, { stopActivity: true })
      }
    } catch {
      // 停跑失败不影响后续等待与排队。
    }
    const timeout = Number.isFinite(services.releaseTimeoutMs) ? services.releaseTimeoutMs : 6000
    if (!(await waitForRelease(ctx, sessionId, timeout))) {
      return queueSessionMove(services, sessionId, workspaceId)
    }
  }
  return performWorkspaceMove(services, body)
}

function describeWorkspaces(ctx, full = false) {
  const registry = registryOf(ctx)
  const workspaces = (typeof registry.list === 'function' ? registry.list() : []).map((workspace) => ({
    id: workspace.id,
    title: workspace.title,
    path: workspace.path,
    sessionIds: [...workspace.sessionIds]
  }))
  const live = []
  try {
    const sessions = sessionsOf(ctx)
    const all = sessions !== undefined && typeof sessions.list === 'function' ? sessions.list() : []
    for (const session of all) {
      if (session !== null && typeof session === 'object' && typeof session.id === 'string') live.push(session.id)
    }
  } catch {
    // 诊断信息尽力而为。
  }
  const archived = [...(registry.archivedSessionIds ?? [])]
  const pinned = [...(registry.pinnedSessionIds ?? [])]
  return {
    archivedSessionCount: archived.length,
    pinnedSessionCount: pinned.length,
    // 归档/置顶的 id 列表对客户端没用（客户端只按 workspace.sessionIds 判断归属），
    // 默认只给数量，排查时用 ?full=1 取全量。
    ...(full ? { archivedSessionIds: archived, pinnedSessionIds: pinned } : {}),
    liveSessionIds: live,
    workspaces
  }
}

function methodGuard(request, response, expected) {
  if (request.method !== expected) {
    response.writeHead(405, { allow: expected })
    response.end()
    return false
  }
  return true
}

export function apply(ctx, config = {}) {
  const options = config !== null && typeof config === 'object' ? config : {}
  ctx.inject(['webServer'], (host) => {
    let dispose = mount(host, options)
    const stopWatch = startSelfReload(host, options, () => dispose, (next) => {
      dispose = next
    })
    host.effect(() => () => {
      try {
        stopWatch()
      } catch {
        // 监视器已关闭。
      }
      try {
        dispose()
      } catch {
        // 卸载阶段的重复释放无需报告。
      }
    }, 'dsh-session-tools: mount')
  })
}

/** 挂载 http 路由与后台轮询；返回卸载函数（热加载时先卸载旧的再挂新的）。 */
export function mount(host, options = {}) {
  const trash = options.trash !== false
  {
    const { dshHome, sessionsRoot, trashDir } = resolvePaths(host, options)
    const services = { ctx: host, dshHome, sessionsRoot, trashDir, trash }
    const disposers = []

    const register = (route) => {
      disposers.push(host.webServer.register(route))
    }

    register({
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/health',
      handler: async (request, response) => {
        if (!methodGuard(request, response, 'GET')) return
        const services_ = {}
        for (const service of ['webServer', 'workspaceRegistry', 'sessions', 'dshHomePath']) {
          try {
            services_[service] = host.get(service) !== undefined
          } catch {
            services_[service] = false
          }
        }
        sendJson(response, 200, {
          ok: true,
          plugin: name,
          version: VERSION,
          build: await buildId(),
          node: process.versions.node,
          sessionsRoot,
          trashDir,
          trash,
          services: services_
        })
      }
    })

    register({
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/info',
      handler: (request, response) => {
        if (!methodGuard(request, response, 'GET')) return
        try {
          const full = String(request.url === undefined ? '' : request.url).indexOf('full=1') >= 0
          sendJson(response, 200, { ok: true, sessionsRoot, trashDir, ...describeWorkspaces(host, full) })
        } catch (error) {
          sendJson(response, error?.status ?? 500, {
            ok: false,
            code: error?.code ?? 'workspace/unavailable',
            error: String(error?.message ?? error)
          })
        }
      }
    })

    register({
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/delete',
      handler: async (request, response) => {
        if (!methodGuard(request, response, 'POST')) return
        try {
          sendJson(response, 200, await deleteSession(services, await readJsonBody(request)))
        } catch (error) {
          sendJson(response, error?.status ?? 500, {
            ok: false,
            code: error?.code ?? 'session/delete-failed',
            error: String(error?.message ?? error)
          })
        }
      }
    })

    register({
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/move',
      handler: async (request, response) => {
        if (!methodGuard(request, response, 'POST')) return
        try {
          sendJson(response, 200, await moveSession(services, await readJsonBody(request)))
        } catch (error) {
          sendJson(response, error?.status ?? 500, {
            ok: false,
            code: error?.code ?? 'session/move-failed',
            error: String(error?.message ?? error)
          })
        }
      }
    })

    register({
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/move-workspace',
      handler: async (request, response) => {
        if (!methodGuard(request, response, 'POST')) return
        try {
          sendJson(response, 200, await moveToWorkspace(services, await readJsonBody(request)))
        } catch (error) {
          sendJson(response, error?.status ?? 500, {
            ok: false,
            code: error?.code ?? 'session/move-workspace-failed',
            error: String(error?.message ?? error)
          })
        }
      }
    })

    register({
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/pending',
      handler: async (request, response) => {
        if (!methodGuard(request, response, 'GET')) return
        try {
          const [deletes, moves] = await Promise.all([readPendingDeletes(sessionsRoot), readPendingMoves(sessionsRoot)])
          sendJson(response, 200, {
            ok: true,
            items: deletes.map((item) => ({ kind: 'delete', ...item, live: isLive(host, item.sessionId) })),
            moves: moves.map((item) => ({ kind: 'move', ...item, live: isLive(host, item.sessionId) }))
          })
        } catch (error) {
          sendJson(response, 500, {
            ok: false,
            code: 'session/pending-failed',
            error: String(error?.message ?? error)
          })
        }
      }
    })

    register({
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/sweep',
      handler: async (request, response) => {
        if (!methodGuard(request, response, 'POST')) return
        try {
          sendJson(response, 200, {
            ok: true,
            deletes: await sweepPendingDeletes(services),
            moves: await sweepPendingMoves(services)
          })
        } catch (error) {
          sendJson(response, 500, {
            ok: false,
            code: 'session/sweep-failed',
            error: String(error?.message ?? error)
          })
        }
      }
    })

    register({
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/purge-recycle',
      handler: async (request, response) => {
        if (!methodGuard(request, response, 'POST')) return
        try {
          sendJson(response, 200, await purgeRecycleBin(services))
        } catch (error) {
          sendJson(response, 500, {
            ok: false,
            code: 'session/purge-failed',
            error: String(error?.message ?? error)
          })
        }
      }
    })

    register({
      kind: 'exact',
      path: ROUTE_PREFIX + '/api/build',
      handler: async (request, response) => {
        if (!methodGuard(request, response, 'GET')) return
        sendJson(response, 200, { ok: true, build: await buildId(), version: VERSION })
      }
    })

    // 客户端半的“最新源码”：浏览器用它做免刷新热加载（模块加载器不会再取一次同一个 bundle）。
    register({
      kind: 'exact',
      path: ROUTE_PREFIX + '/client-latest.js',
      handler: async (request, response) => {
        if (!methodGuard(request, response, 'GET')) return
        try {
          const file = path.join(packageDir(), 'client', 'client.js')
          const source = await fs.readFile(file, 'utf8')
          response.writeHead(200, {
            'content-type': 'text/javascript; charset=utf-8',
            'cache-control': 'no-store'
          })
          response.end(source)
        } catch (error) {
          sendJson(response, 500, { ok: false, code: 'client/unreadable', error: String(error?.message ?? error) })
        }
      }
    })

    // 排队删除的后台清理：宿主持有会话时不能动文件，等它关闭（或进程重启）后自动完成。
    const tick = () => {
      Promise.all([sweepPendingDeletes(services), sweepPendingMoves(services)]).catch(() => {
        // 轮询失败下一轮再试。
      })
    }
    const timer = setInterval(tick, 3000)
    if (typeof timer.unref === 'function') timer.unref()
    const kickoff = setTimeout(tick, 1500)
    if (typeof kickoff.unref === 'function') kickoff.unref()

    // 启动清空回收站：每个进程一次（热加载重挂不会重复触发）。
    let purgeTimer = null
    if (claimStartupPurge()) {
      purgeTimer = setTimeout(() => {
        purgeRecycleBinWhenReady(services).catch(() => {
          // 下次启动再试。
        })
      }, 3000)
      if (typeof purgeTimer.unref === 'function') purgeTimer.unref()
    }

    return () => {
      clearInterval(timer)
      clearTimeout(kickoff)
      if (purgeTimer !== null) clearTimeout(purgeTimer)
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // 卸载阶段的重复释放无需报告。
        }
      }
      disposers.length = 0
    }
  }
}

function packageDir() {
  return path.dirname(path.dirname(fileURLToPath(import.meta.url)))
}

/** 源码/客户端文件的修改时间，浏览器用它判断是否要重新加载插件。 */
async function buildId() {
  let stamp = 0
  for (const rel of ['lib/index.js', 'client/client.js']) {
    try {
      const stat = await fs.stat(path.join(packageDir(), rel))
      stamp = Math.max(stamp, stat.mtimeMs)
    } catch {
      // 文件缺失时忽略。
    }
  }
  return String(Math.round(stamp))
}

/**
 * 热加载宿主半：轮询自己的 `lib/index.js`，变更后重新 import 并重新挂载路由。
 *
 * 不用 fs.watch：installer 是“删目录再复制”，watch 句柄会跟着旧 inode 失效；
 * 轮询 mtime+size 对目录被整体替换也成立（1 秒一次，开销可忽略）。
 */
function startSelfReload(host, options, readDispose, writeDispose) {
  const entry = path.join(packageDir(), 'lib', 'index.js')
  let stamp = null
  let ticking = false
  let stopped = false

  async function signature() {
    try {
      const stat = await fs.stat(entry)
      return stat.mtimeMs + ':' + stat.size
    } catch {
      return null
    }
  }

  async function reload() {
    try {
      await new Promise((resolve) => setTimeout(resolve, 250).unref())
      const url = new URL('./index.js?reload=' + Date.now(), import.meta.url).href
      const mod = await import(url)
      const old = readDispose()
      try {
        old()
      } catch {
        // 旧实例可能已被释放。
      }
      writeDispose(mod.mount(host, options))
      console.log('[dsh-session-tools] hot reloaded host half')
    } catch (error) {
      console.error('[dsh-session-tools] hot reload failed:', error)
    }
  }

  const interval = setInterval(async () => {
    if (stopped || ticking) return
    ticking = true
    try {
      const next = await signature()
      if (stamp === null) {
        stamp = next
      } else if (next !== null && next !== stamp) {
        stamp = next
        await reload()
      }
    } finally {
      ticking = false
    }
  }, 1000)
  if (typeof interval.unref === 'function') interval.unref()
  signature().then((value) => {
    if (stamp === null) stamp = value
  })

  return () => {
    stopped = true
    clearInterval(interval)
  }
}

/** 仅供离线测试使用，不属于插件契约。 */
export const __test = {
  VERSION,
  deleteSession,
  moveSession,
  moveToWorkspace,
  anchorFor,
  projectKey,
  escapeSegment,
  locateSessionDir,
  findSessionLog,
  readSessionHeaderFromDir,
  resolveHome,
  resolvePaths,
  decodeZstd,
  encodeZstd,
  scanZstdFrames,
  measureZstdFrame,
  readPendingDeletes,
  writePendingDeletes,
  sweepPendingDeletes,
  ensureRecycleWorkspace,
  findRecycleWorkspace,
  purgeRecycleBin,
  claimStartupPurge,
  markPendingDelete,
  removePendingDelete,
  forgetSession,
  readPendingMoves,
  writePendingMoves,
  sweepPendingMoves,
  performWorkspaceMove,
  removeSessionDir,
  waitForRelease,
  SESSION_ID_RE
}
