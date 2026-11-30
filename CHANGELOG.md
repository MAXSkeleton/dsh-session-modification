# Changelog

## 0.5.1 — 2026-11-29

- **安装方式修正**：以前把插件实体目录直接塞进 `<profile>/node_modules`，它不是 `dependencies` 里声明过的依赖，
  profile 跑 `pnpm install` / 清理依赖时会把它当野目录删掉 —— 表现是插件页显示「未安装 / 未运行」、
  启动日志 `cannot resolve profile bundle "dsh-session-tools"`。
- 现在安装到 `<profile>/dsh-bundles/dsh-session-tools`，并在 profile `package.json` 里登记
  `"dsh-session-tools": "file:dsh-bundles/dsh-session-tools"`，由 DSH 自带 pnpm 生成 node_modules 入口；
  installer 的 install / uninstall 都会自动跑一次 pnpm，并清掉旧方式的残留。
- README 安装与排障段落同步更新。

## 0.5.0 — 2026-11-28

- 适配 DSH 0.2.2-rc.5（`workspaceRegistry` 方法与会话行 slot 均未变，实测通过）。
- `/api/info` 默认只返回归档/置顶的**数量**，不再附带大量 id；排查时用 `?full=1`。
- `/api/health` 增加 `build`（插件文件时间戳）与 `node` 字段，便于确认当前加载的代码版本。
- 浏览器半：页面在后台时暂停热加载轮询（回到前台立即补一次）；「工作区调整 ›」二级菜单支持 `Esc` 收起。
- 自测新增 info 载荷断言；仍然 `all checks passed`。

## 0.4.3 — 2026-11-27

- 新增「退出后自动清空回收站」：DSH 下次启动约 3 秒后，回收站里的会话被永久删除
  （日志目录、Workspace 记账、待办队列一并清理），每个进程只执行一次。
- 还开着的会话会跳过，留到下一次启动；把会话移出回收站即取消删除。
- 新增 `POST /dsh-session-tools/api/purge-recycle` 供手动触发。

## 0.4.2 — 2026-11-27

- 「工作区调整 ›」二级菜单按视口自适应：宽度/最大高度限制在窗口内，靠下的行自动上翻，
  内容过多时在面板内滚动，不再出现选项被窗口挡住无法点选的情况。
- 宿主半热加载从 `fs.watch` 改为每秒轮询 `lib/index.js` 的 `mtimeMs:size`，
  安装脚本“删目录再复制”后也能正常自更新。

## 0.4.1 — 2026-11-27

- 修复菜单项消失：`Row` 曾把 React 传给函数组件的第二个参数（legacy context，恒为 `{}`）
  当成 children 渲染，触发 React error #31，宿主捕获后丢弃整条菜单项。现在只读 `props.children`。
- 菜单行改为自绘 `role="menuitem"` 按钮（`white-space: nowrap` + 省略号），
  不再被 144px 宽的宿主菜单面板挤成两行；同时修复点击第二页时被宿主
  `document` 捕获阶段的 `pointerdown` 先关掉菜单的问题。

## 0.4.0 — 2026-11-27

- 删除会话改为「搬进回收站工作区」，从回收站移出即取消删除。
- 会话在任意工作区之间真实搬迁：改写日志头行 `cwd`、移动目录、同步 Workspace 记账。
- 会话仍开着时排队处理（`pending-deletes.json` / `pending-moves.json`），关闭后自动完成。
- 宿主半与浏览器半均支持热加载，改代码后无需重启、无需刷新页面。

## 0.3.1 — 2026-11-27

- 修复会截断会话日志的严重 bug：DSH 日志是**多帧拼接的 zstd**，整文件
  `zstdDecompressSync` 只解第一帧。现在按帧边界逐帧解码，写盘后做读回校验，
  校验不过不删除源目录；删除/搬迁前先把原日志备份进 `trash-sessions`。

## 0.3.0

- 新增会话在工作区之间移动（初版）、同日排序（移到最前/上移/下移）。

## 0.2.0

- 会话行菜单：移到最前 / 上移一位 / 下移一位 / 删除会话。

## 0.1.0

- 首个版本：侧边栏会话行的排序与删除。
