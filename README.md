# dsh-session-tools

给 DSH 侧栏会话行「…」菜单补上 **移动会话到其它工作区** 与 **删除会话** 的插件。

DSH 本体不提供会话删除，也没有「把会话搬到另一个工作区」的入口：会话只能归档，jsonl 日志
会一直累积（`dsh-session-persistence/README.zh.md`「无删除或保留接口」、
`dsh-client-ui-workspace/README.zh.md`「没有 Session 删除」）。本插件复用宿主自己的
Workspace 记账与 jsonl 目录布局把这两件事补齐，不修改任何宿主包。

```
侧栏 · 会话行 "..." 菜单
├─ 工作区调整 ›     ← 悬停展开，列出其它所有工作区，点一下就把会话搬过去
├─────────────────────
├─ 置顶 / 重命名 / 分支 / 归档 / 复制 ID   ← 原生
├─────────────────────
└─ 删除会话         ← 红色；移进「回收站」工作区，默认弹窗二次确认
```

删除不是销毁：会话会被搬进一个叫 **回收站** 的工作区（`<DSH_HOME>/recycle-bin`）。
想撤销，就用「工作区调整」把它移回任意工作区——**移出回收站 = 取消删除**。

## 兼容性

| 项目 | 要求 |
| --- | --- |
| DSH 运行时 | `>= 0.2.1-rc.2 < 0.4.0`（写入 `engines.dsh`，宿主据此做兼容性闸门）；已在 0.2.1-rc.2 与 **0.2.2-rc.5** 上实测 |
| Profile | desktop 或 web 均可（只要启用了 `webServer` 与 `workspaceRegistry`） |
| 构建工具 | 不需要。宿主半是纯 ESM，浏览器半是手写 lazy-CJS |
| 额外依赖 | 无 |

## 功能

| 菜单项 | order | 作用 |
| --- | --- | --- |
| 工作区调整 › | 455 | 悬停/点击展开二级菜单，列出除当前工作区外的所有工作区；点击把会话的文件与记账一起搬过去 |
| 删除会话 | 600（分隔线后，红色，默认二次确认） | 把会话搬进「回收站」工作区；移出回收站即取消删除 |

- 「工作区调整 ›」的搬迁是**真的换工作区**：会话日志首行的 `cwd` 会被改写成目标工作区的路径，
  目录移动到 `<sessionsRoot>/<目标项目目录>/` 下，Workspace 记账同步 detach/attach，
  重启后它仍属于新工作区。
- 删除 = **搬进回收站**（0.4.0 起）：插件会确保存在名为「回收站」的工作区
  （目录 `<DSH_HOME>/recycle-bin`），把会话连文件带记账一起搬过去，并清掉归档/置顶标记。
  之后用「工作区调整」把它移回任何工作区，就会被视为**取消删除**。
  真正销毁要显式传 `permanent: true`（API 层面，菜单里不提供）。
- **退出软件后自动清空**（0.4.3 起）：DSH 下次启动时（约 3 秒后，每个进程只做一次），
  回收站里的会话会被永久删除——日志目录、记账、待办队列一并清掉。
  还开着的会话会跳过，留到下一次启动；想保住某个会话，就在退出前用「工作区调整」把它移出回收站。
  手动触发用 `POST /api/purge-recycle`。
- 会话还在应用里开着时：删除与搬迁都不会动正在写的文件，只先记进待办队列
  （`<DSH_HOME>/session-tools/pending-deletes.json` / `pending-moves.json`），
  等宿主释放该会话（切走、刷新、或重启后没再打开）再由后台每 3 秒真正落盘。
  此时界面会提示“已排队/已移入回收站，关闭后自动完成”。
  想看队列用 `GET /api/pending`，手动触发清理用 `POST /api/sweep`。
- 搬迁和删除都**不会被“会话还开着”挡住**（0.3.2 起删除、0.3.3 起搬迁）。
- 删除确认弹窗右下角的「不再提示」会写进浏览器 `localStorage`
  （`dsh-session-tools:skip-delete-confirm`），之后删除不再弹窗；清掉该键即可恢复。

## 热加载（0.4.0 起）

改完插件代码不需要重启 DSH，也不需要刷新页面：

- 宿主半：`apply()` 每秒轮询自己的 `lib/index.js`（`mtimeMs:size`），变化后 250ms 去抖，
  重新 `import` 新模块、卸掉旧路由、挂上新路由（失败只会打日志，不影响正在运行的路由）。
  用轮询而不是 `fs.watch`，是因为安装脚本会“删目录再复制”，watch 句柄会跟着旧 inode 失效。
- 浏览器半：每 2.5 秒 `GET /api/build`（源码 mtime）；发现变化就带着
  `?t=<时间戳>` 重新加载 `/dsh-session-tools/client-latest.js`，卸载旧的 slot 注册、
  注册新的组件，不刷新页面。

也就是说：改代码 → 保存 → 几秒内菜单就变成新行为。第一次从 0.3.x 升到 0.4.0，
因为旧版本还没有这段逻辑，需要重启一次；之后都不用了。

## 数据安全（0.3.1 起）

DSH 的会话日志是**多帧拼接的 zstd**（每批记录一个 frame）。Node 的
`zlib.zstdDecompressSync(buf)` 一次只解**第一帧**，所以“整文件解压 → 改头行 → 重新压缩”
会把日志截成只剩头行（0.3.0 的 bug）。0.3.1 的处理：

1. `scanZstdFrames()` 逐帧扫描并解出**全部** frame，再拼回完整 JSONL；
2. 重编码固定为两帧：第一帧恰好是头行（宿主校验要求），第二帧是其余正文；
3. 写盘后**读回校验**——解出的文本必须与预期逐字节相同，否则删掉目标目录、
   抛 `session/verify-failed`，**源目录一个字节都不动**；
4. 校验通过后，先把原日志复制到 `<DSH_HOME>/trash-sessions/<ISO 时间>-<sessionId>/`，
   再删源目录；返回值里的 `backup` 就是这个保底副本。

遇到 `session/verify-failed` 说明日志结构异常（例如手工改过），会话保持原位，可放心排查。

## 更新记录

### 0.5.1（2026-11-29）

- **安装方式修正**：插件源码改放 `<profile>/dsh-bundles/dsh-session-tools`，并在 profile
  `package.json` 里登记为 `file:dsh-bundles/dsh-session-tools` 依赖，由 pnpm 生成 `node_modules` 入口。
  以前手工往 `node_modules` 里塞实体目录，它不是声明过的依赖，profile 跑 pnpm 安装 / 清理依赖时
  会被当野目录删掉 —— 表现就是插件页显示「未安装 / 未运行」、
  `cannot resolve profile bundle "dsh-session-tools"`。
- `install/install.mjs` 安装时会自动跑一次 DSH 自带的 pnpm（`install` / `uninstall` 都跑），
  并清掉旧方式留下的 `node_modules/dsh-session-tools` 残留。

### 0.5.0（2026-11-28）

- 适配 DSH **0.2.2-rc.5**：`workspaceRegistry` 方法与会话行 slot 均未变，实测通过。
- `/api/info` 默认不再返回归档 / 置顶的完整 id 列表（客户端并不需要），只给数量；排查时加 `?full=1`。
- `/api/health` 增加 `build`、`node` 字段，便于确认当前加载的是哪一份代码。
- 浏览器半：页面切到后台时暂停热加载轮询；第二页子菜单支持 `Esc` 收起。

## 安装

### 推荐：安装脚本

把插件目录（或解压后的 zip）放到任意位置，执行：

```bash
node install/install.mjs
# 指定 profile：
node install/install.mjs --profile "$HOME/.dsh/profiles/desktop"
```

脚本会：

1. 把插件源码放进 `<profile>/dsh-bundles/dsh-session-tools`；
2. 在 `<profile>/package.json` 里登记 `"dsh-session-tools": "file:dsh-bundles/dsh-session-tools"`，
   并把 `dsh-session-tools` 追加进 `dsh.profile.bundles`（去重），原清单备份为
   `package.json.dsh-session-tools.bak`；
3. 用 DSH 自带的 pnpm 跑一次 `pnpm install`，让 `node_modules` 里出现可解析的入口。

然后 **完全退出并重新启动 DSH**（不是刷新页面）。

> 不要把插件目录直接拷进 `<profile>/node_modules`：那不是声明过的依赖，profile 下次
> `pnpm install` / 依赖清理会把它当野目录删掉（页面显示「未安装」，日志是
> `cannot resolve profile bundle ...`）。走 `dsh-bundles` + `file:` 依赖，pnpm 才知道它该留着。

### 手动安装

1. 复制本目录到 `<DSH_HOME>/profiles/<profile>/dsh-bundles/dsh-session-tools`；
2. 在 `<profile>/package.json` 的 `dependencies` 里加入
   `"dsh-session-tools": "file:dsh-bundles/dsh-session-tools"`，并在 `dsh.profile.bundles` 数组里加入 `"dsh-session-tools"`；
3. 在该 profile 目录跑一次 `pnpm install`（找不到 pnpm 就用 DSH 自带的 `<runtime>/dependencies/pnpm/bin/pnpm.cjs`）；
4. 重启 DSH。

不需要改 `cordis.patch.yml`：包内自带的 patch 会在组装 profile 时把自己插入树中。

### 从 npm / 插件市场

```bash
dsh plugin --profile desktop add dsh-session-tools
```

前提是该包已发布到 npm（`package.json` 的 `files` 已限定发布内容）。

## 验证

```bash
curl http://127.0.0.1:<port>/dsh-session-tools/api/health
```

返回 `ok: true` 且 `services.workspaceRegistry` 为 `ready` 即加载正常；`404` 表示 bundle
没有被加载（检查 `dsh.profile.bundles` 与插件目录位置）。

## HTTP 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/dsh-session-tools/api/health` | 版本、构建号、Node 版本、会话根目录、回收站目录、各服务就绪状态 |
| GET | `/dsh-session-tools/api/info` | 各 Workspace 及其会话顺序；归档/置顶只给数量（`archivedSessionCount`/`pinnedSessionCount`），排查时加 `?full=1` 取完整 id 列表 |
| POST | `/dsh-session-tools/api/move-workspace` | `{ "sessionId": "...", "workspaceId": "..." }`；会话开着时返回 `{ queued: true }`，关闭后由后台自动搬 |
| POST | `/dsh-session-tools/api/delete` | `{ "sessionId": "...", "permanent"?: boolean, "workspaceId"?: "..." }`；会话开着时返回 `{ queued: true }`，文件清理进待办队列 |
| POST | `/dsh-session-tools/api/move` | `{ "sessionId": "...", "mode": "top"\|"bottom"\|"up"\|"down"\|"index", "index"?: number }`（同工作区内排序） |
| GET | `/dsh-session-tools/api/pending` | 两个待办队列：`items`（删除）与 `moves`（搬迁），各带 `live` 标记 |
| POST | `/dsh-session-tools/api/sweep` | 立即执行一次清理（返回 `{ deletes, moves }`） |
| POST | `/dsh-session-tools/api/purge-recycle` | 立即清空回收站（返回 `{ purged, skipped }`；启动时也会自动跑一次） |

错误统一为 `{ "ok": false, "code": "...", "error": "..." }`：

| code | HTTP | 含义 |
| --- | --- | --- |
| `session/active` | 409 | 会话正在运行（0.3.3 起删除与搬家都改成排队，通常不再返回；保留给旧版客户端） |
| `session/not-accounted` | 404 | 该会话不在任何 Workspace 记账里 |
| `session/not-found` | 404 | 磁盘上找不到该会话的日志目录 |
| `session/same-location` | 409 | 目标目录与该会话当前目录相同 |
| `session/mismatch` | 409 | 日志头行的 id 与请求的 sessionId 不一致 |
| `session/zstd-unsupported` | 501 | 运行时缺少 zstd 压缩 API（DSH 自带 node ≥ 24 才有） |
| `workspace/not-found` | 404 | 目标工作区不存在 |
| `workspace/path-missing` | 409 | 目标工作区目录在磁盘上不存在 |
| `request/invalid-session-id` | 400 | 会话 id 非法 |
| `workspace/unavailable` | 503 | 宿主没有 `workspaceRegistry` 服务 |
| `workspace/move-invalid` | 409 | 宿主拒绝了该锚点 |

## 卸载

```bash
node install/install.mjs --uninstall
```

或手动：从 `dsh.profile.bundles` 删掉 `dsh-session-tools`、从 `dependencies` 删掉
`"dsh-session-tools": "file:dsh-bundles/dsh-session-tools"`、删除 `<profile>/dsh-bundles/dsh-session-tools`，
在 profile 目录跑一次 `pnpm install`，重启 DSH。

误删的会话可从 `<DSH_HOME>/trash-sessions/` 原样搬回
`sessions/<项目目录>/session-<id>/`，宿主会在下次稳定观察时重建搜索索引。

## 排障

| 现象 | 处理 |
| --- | --- |
| 菜单没有新增项 | 先刷新页面（客户端半随 bundles 加载）；仍没有则核对 `/api/health`。health 返回 200 但菜单仍空，去渲染进程日志里搜 `entry crashed in 'sidebar.workspaces.session.menu.item'` |
| 日志出现 `entry crashed in 'sidebar.workspaces.session.menu.item': React error #31 ... object with keys {}` | 0.4.1 之前的问题：`Row` 把 React 传给函数组件的第二个参数（legacy context，恒为空对象 `{}`）当成 children 渲染了，宿主捕获异常后丢掉整条菜单项。升级到 0.4.1 即可恢复（children 只从 `props.children` 取） |
| 插件页显示「未安装 / 未运行」，红字 `cannot resolve profile bundle "dsh-session-tools"` | 插件副本被 profile 的 pnpm 清理删掉了（旧安装方式把实体目录直接塞进 `node_modules`，不是声明过的依赖）。跑一次新版 `node install/install.mjs --profile <profile>`，它会改成 `dsh-bundles` + `file:` 依赖并重新 pnpm install，然后重启 DSH |
| `/api/health` 404，但 `<profile>/dsh-bundles/dsh-session-tools` 已存在 | profile 补丁层 `cordis.patch.yml` 里有 `- id: dsh-session-tools` + `disabled: true`，它盖在 bundle 层之后、把宿主半禁用；删掉这一块即可（`install/install.mjs` 会自动清理并留 `.bak`） |
| `/api/health` 404 | bundle 未被加载：核对 profile `dsh.profile.bundles` 里有 `dsh-session-tools`、`<profile>/node_modules/dsh-session-tools` 能解析（`node -e "console.log(require.resolve('dsh-session-tools/package.json'))"`） |
| `503 workspace/unavailable` | 当前 profile 未启用 `workspaceRegistry`（非标准发行版） |
| 删除后侧栏仍有该行 | 刷新页面；记账与磁盘已清理，界面只是缓存 |
| 「工作区 ›」展开后没有条目 | 当前只有一个工作区，或该会话不在任何工作区记账里 |

## 实现要点

- **Host 半** `lib/index.js`：只对 `webServer` 硬依赖（`ctx.inject(['webServer'])`），
  `workspaceRegistry` / `sessions` 在请求时惰性获取，服务缺失返回 503 而不是让插件加载失败。
- **删除顺序**：活跃检查 → `fs.rename` 到回收站（或 `fs.rm`）→ `workspace.detachSession()`
  → `registry.unarchiveSession()/unpinSession()`（幂等，失败不阻断）。
- **跨工作区搬迁**：宿主 `attachSession()` 只接受头行 `cwd` 与 `workspace.path` 完全一致的会话，
  而 `readSessionHeader()` 会命中启动时建的头行缓存。因此搬迁顺序是：解压日志 → 改首行 `cwd`
  → 按新 `cwd` 的项目目录名（`projectKey`）落到新位置 → `registry.headers.delete(id)` 逼宿主
  重读 → `target.attachSession(id)`；万一 attach 拒绝（例如工作区记录被外部改过），退回
  `registry.host.rememberSessionPath(id, path)` + `workspace.mutate()` 直接补记账。
- **会话目录定位**：不依赖项目目录名的转义规则，而是在 `<sessionsRoot>/*/` 下按
  `sessionId`、转义后的 `sessionId`、`session-` 加两者的四种目录名试探，再读首行校验 `id`，
  因此裸 uuid、`session-<uuid>`、`mnemon-review-v1-<uuid>` 三种现存形态都能命中。
- **函数组件的 children 只在 `props.children`**：React 调用函数组件时传的是 `(props, legacyContext)`，第二个参数恒为空对象 `{}`，不是 children。从第二个参数取子节点会渲染出 `object with keys {}`，触发 React error #31，宿主捕获后把整个 slot 条目丢弃——现象是「菜单少了几项」但 `/api/health` 一切正常。0.4.1 修的就是这个坑：`Row` 改为只读 `props.children`。
- **Client 半** `client/client.js`：`window.__ModuleLoader__.load({ id, factory })` 手写
  lazy-CJS；用 `ROWS.forEach(makeRow)` 为每个条目生成独立闭包（避免 `var` 循环闭包导致
  多个条目指向同一回调）；「工作区 ›」的二级菜单与删除确认弹窗都用原生 DOM（`document.body`
  + `position: fixed`），因为宿主菜单面板有 `overflow:auto` 且用 `closeOnPointerLeave`，
  塞进去会被横向裁切或被判定为「移出」而关闭；`MenuItemButton` 取不到时退回原生
  `role="menuitem"` 按钮；成功后 `location.reload()` 同步侧栏与主视图。

## 开发与自测

```bash
node tools/session-tools-selftest.mjs
```

用假 Workspace / 假 Registry / 临时目录覆盖删除、排序、路由与浏览器半注册逻辑，
不接触真实会话数据。

## License

MIT
