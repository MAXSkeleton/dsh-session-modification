/**
 * 浏览器半：会话行「…」菜单里的两条。
 *
 * 1. 「工作区调整 ›」——悬停展开第二页，列出其他工作区，点击把会话搬过去。
 *    第二页挂在 body（portal），因为菜单面板自带 overflow:auto 会裁掉右伸的面板；
 *    同时用 window 捕获阶段的 pointerdown 拦住宿主“点外面关菜单”的逻辑。
 * 2. 「删除会话」——红色；先确认再执行。删除 = 搬进「回收站」工作区。
 *
 * 两条都用原生 button 自绘（MenuItemButton 不透传尺寸/换行控制，窄面板里会折行）。
 *
 * 热加载：定时问宿主 `/api/build`（源码 mtime），变了就重新加载自己的 bundle 并重注册 slot，
 * 不需要刷新页面。
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-tools',
  factory: function (require) {
    var react = require('react')
    var ReactDOM = null
    try {
      ReactDOM = require('react-dom')
    } catch (error) {
      ReactDOM = null
    }
    var h = react.createElement

    var SLOT = 'sidebar.workspaces.session.menu.item'
    var BUILD_URL = '/dsh-session-tools/api/build'
    var CLIENT_URL = '/dsh-session-tools/client-latest.js'
    var SKIP_KEY = 'dsh-session-tools:skip-delete-confirm'
    var STATE_KEY = '__DSH_SESSION_TOOLS__'

    function isChinese() {
      var lang = ''
      try {
        lang = String(navigator.language || '')
      } catch (error) {
        lang = ''
      }
      return lang.toLowerCase().indexOf('zh') === 0
    }

    var zh = isChinese()
    var TEXT = {
      workspace: zh ? '工作区调整' : 'Move to workspace',
      current: zh ? '当前' : 'Current',
      loading: zh ? '读取中…' : 'Loading…',
      empty: zh ? '没有其他工作区' : 'No other workspace',
      failed: zh ? '读取失败，鼠标移开再试' : 'Failed to load',
      moving: zh ? '移动中…' : 'Moving…',
      remove: zh ? '删除会话' : 'Delete session',
      skip: zh ? '不再提示' : "Don't ask again",
      cancel: zh ? '取消' : 'Cancel',
      confirmDelete: zh ? '删除' : 'Delete',
      dialogTitle: zh ? '删除会话' : 'Delete session',
      dialogBody: function (title) {
        return zh
          ? '「' + title + '」会被移进「回收站」工作区，不再出现在原来的分组里。想撤销，就用「工作区调整」把它移回任意工作区——移出回收站即取消删除。'
          : '"' + title + '" moves to the recycle-bin workspace. Moving it back out to any workspace cancels the deletion.'
      },
      working: zh ? '处理中…' : 'Working…',
      queued: zh
        ? '已移入回收站。这条对话在应用里还开着，文件会在它关闭后自动搬过去（重启 DSH 后也会自动完成）。'
        : 'Moved to the recycle bin. The conversation is still open, so its files move once it closes (or automatically after DSH restarts).',
      moveQueued: zh
        ? '已排队。这条对话还开着，关闭它（切到别的对话、刷新或重启）后会自动搬到目标工作区。'
        : 'Queued. Once this conversation closes (switch away, reload, or restart DSH) it moves to the target workspace automatically.'
    }

    var CSS = [
      '.dsh-st-row{display:flex;align-items:center;gap:6px;box-sizing:border-box;width:100%;min-width:0;padding:6px 10px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;white-space:nowrap;text-align:left;cursor:pointer;}',
      '.dsh-st-row:hover{background:var(--dsw-alias-interactive-bg-hover);}',
      '.dsh-st-row:focus-visible{outline:2px solid var(--dsw-alias-border-l3);outline-offset:-2px;}',
      '.dsh-st-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dsh-st-caret{flex:0 0 auto;margin-left:auto;padding-left:6px;opacity:.55;font-size:11px;line-height:1;}',
      '.dsh-st-sep{margin:4px 0;border-top:1px solid var(--dsw-alias-border-l2);}',
      '.dsh-st-danger{color:var(--dsw-alias-state-error-primary);}',
      '.dsh-st-danger:hover{background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary);}',
      '.dsh-st-sub{position:fixed;z-index:120;box-sizing:border-box;width:272px;max-height:60vh;overflow-y:auto;padding:4px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);box-shadow:0 8px 24px rgba(0,0,0,.28);}',
      '.dsh-st-sub-title{padding:6px 10px 4px;font-size:11px;color:var(--dsw-alias-label-caption);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.dsh-st-sub button{display:block;box-sizing:border-box;width:100%;padding:6px 10px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:18px;text-align:left;cursor:pointer;}',
      '.dsh-st-sub button:hover{background:var(--dsw-alias-interactive-bg-hover);}',
      '.dsh-st-sub button:disabled{opacity:.6;cursor:default;}',
      '.dsh-st-sub-name{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.dsh-st-sub-path{display:block;font-size:11px;color:var(--dsw-alias-label-caption);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.dsh-st-muted{padding:6px 10px;font-size:12px;color:var(--dsw-alias-label-secondary);}',
      '.dsh-st-mask{position:fixed;inset:0;z-index:200;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-mask-1);}',
      '.dsh-st-dialog{width:min(420px,calc(100vw - 32px));padding:18px 18px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-2);box-shadow:0 16px 48px rgba(0,0,0,.35);}',
      '.dsh-st-dialog h3{margin:0 0 10px;font-size:15px;color:var(--dsw-alias-label-primary);}',
      '.dsh-st-dialog p{margin:0 0 14px;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-secondary);}',
      '.dsh-st-dialog-err{margin:0 0 10px;font-size:12px;color:var(--dsw-alias-state-error-primary);}',
      '.dsh-st-dialog-foot{display:flex;align-items:center;gap:10px;justify-content:flex-end;}',
      '.dsh-st-check{display:flex;align-items:center;gap:6px;margin-right:auto;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer;}',
      '.dsh-st-btn{padding:6px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer;}',
      '.dsh-st-btn:hover{background:var(--dsw-alias-interactive-bg-hover);}',
      '.dsh-st-btn-danger{border-color:transparent;background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary-foreground);}',
      '.dsh-st-btn-danger:hover{filter:brightness(1.08);background:var(--dsw-alias-state-error-primary);}'
    ].join('')

    function ensureStyles() {
      try {
        if (document.getElementById('dsh-session-tools-styles') !== null) return
        var style = document.createElement('style')
        style.id = 'dsh-session-tools-styles'
        style.textContent = CSS
        document.head.appendChild(style)
      } catch (error) {
        console.error('dsh-session-tools: styles', error)
      }
    }

    function callApi(pathname, body, method) {
      var init = { method: method || 'POST', headers: {} }
      if (init.method !== 'GET') {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(body || {})
      }
      return fetch('/dsh-session-tools/api/' + pathname, init).then(function (response) {
        return response.json().catch(function () {
          return null
        }).then(function (payload) {
          if (!response.ok) {
            var error = new Error(payload && payload.error ? payload.error : 'HTTP ' + response.status)
            error.code = payload && payload.code ? payload.code : 'http/' + response.status
            throw error
          }
          return payload
        })
      })
    }

    function reloadPage() {
      try {
        window.location.reload()
      } catch (error) {
        console.error('dsh-session-tools: reload', error)
      }
    }

    function readSkip() {
      try {
        return window.localStorage.getItem(SKIP_KEY) === '1'
      } catch (error) {
        return false
      }
    }

    function writeSkip() {
      try {
        window.localStorage.setItem(SKIP_KEY, '1')
      } catch (error) {
        console.error('dsh-session-tools: localStorage', error)
      }
    }

    // useMenuOpenState 是 hook：必须在渲染期调用，取值后在事件里用。
    function useMenuSetter(props) {
      var pair = null
      if (props && typeof props.useMenuOpenState === 'function') {
        try {
          pair = props.useMenuOpenState()
        } catch (error) {
          pair = null
        }
      }
      return Array.isArray(pair) && typeof pair[1] === 'function' ? pair[1] : null
    }

    function Row(props) {
      return h('button', {
        type: 'button',
        role: 'menuitem',
        className: 'dsh-st-row' + (props.danger === true ? ' dsh-st-danger' : ''),
        onPointerEnter: props.onPointerEnter,
        onPointerLeave: props.onPointerLeave,
        onFocus: props.onPointerEnter,
        onClick: props.onSelect
      },
      h('span', { className: 'dsh-st-label' }, props.children),
      props.caret === true ? h('span', { className: 'dsh-st-caret' }, '›') : null)
    }

    // ---------------------------------------------------------------- 工作区调整

    function WorkspaceAdjustRow(props) {
      var sessionId = props.sessionId
      var setMenuOpen = useMenuSetter(props)
      var openState = react.useState(false)
      var open = openState[0]
      var setOpen = openState[1]
      var dataState = react.useState(null)
      var data = dataState[0]
      var setData = dataState[1]
      var errorState = react.useState(null)
      var error = errorState[0]
      var setError = errorState[1]
      var rectState = react.useState(null)
      var rect = rectState[0]
      var setRect = rectState[1]
      var movingState = react.useState(null)
      var moving = movingState[0]
      var setMoving = movingState[1]
      var rowRef = react.useRef(null)
      var subRef = react.useRef(null)
      var closeTimer = react.useRef(null)

      function clearClose() {
        if (closeTimer.current !== null) {
          clearTimeout(closeTimer.current)
          closeTimer.current = null
        }
      }

      function scheduleClose() {
        clearClose()
        closeTimer.current = setTimeout(function () {
          closeTimer.current = null
          setOpen(false)
        }, 450)
      }

      function show() {
        clearClose()
        var node = rowRef.current
        if (node !== null && typeof node.getBoundingClientRect === 'function') {
          setRect(node.getBoundingClientRect())
        }
        setOpen(true)
      }

      function hide() {
        clearClose()
        setOpen(false)
      }

      react.useEffect(function () {
        return function () {
          clearClose()
        }
      }, [])

      // 只要面板开着，就拦住宿主“点面板外关闭菜单”的捕获监听；
      // 否则点在 portal 里的第二页上时，整页菜单会先被关掉，点击永远到不了按钮。
      react.useEffect(function () {
        if (!open) return undefined
        function onPointerDown(event) {
          var node = subRef.current
          if (node !== null && node.contains(event.target)) {
            event.stopPropagation()
            return
          }
          hide()
        }
        // Esc 只收起第二页，不惊动宿主菜单；指针在第二页里按 Esc 也走这里。
        function onKeyDown(event) {
          if (event.key === 'Escape') {
            event.stopPropagation()
            event.preventDefault()
            hide()
          }
        }
        window.addEventListener('pointerdown', onPointerDown, true)
        window.addEventListener('keydown', onKeyDown, true)
        return function () {
          window.removeEventListener('pointerdown', onPointerDown, true)
          window.removeEventListener('keydown', onKeyDown, true)
        }
      }, [open])

      react.useEffect(function () {
        if (!open || data !== null) return undefined
        var cancelled = false
        callApi('info', null, 'GET').then(function (payload) {
          if (cancelled) return
          setData(payload)
        }).catch(function (reason) {
          if (cancelled) return
          setError(reason)
          console.error('dsh-session-tools: info', reason)
        })
        return function () {
          cancelled = true
        }
      }, [open, data])

      var workspaces = data !== null && Array.isArray(data.workspaces) ? data.workspaces : []
      var currentId = null
      var currentTitle = ''
      workspaces.forEach(function (workspace) {
        if (currentId === null && Array.isArray(workspace.sessionIds) && workspace.sessionIds.indexOf(sessionId) >= 0) {
          currentId = workspace.id
          currentTitle = workspace.title || workspace.path || workspace.id
        }
      })
      var others = workspaces.filter(function (workspace) {
        return workspace.id !== currentId
      })

      var submenu = null
      if (open && rect !== null) {
        // 面板要完整落在视口内：高度先夹到窗口剩余空间，再把 top 收回到能放下它的位置，
        // 否则靠窗口底部的会话行会展开出一截选不到的菜单（内容超出部分在面板内滚动）。
        var vw = window.innerWidth || 1280
        var vh = window.innerHeight || 800
        var width = Math.min(272, Math.max(180, vw - 24))
        var maxHeight = Math.max(140, Math.min(360, vh - 24))
        var left = rect.right + 6
        if (left + width > vw - 8) left = rect.left - width - 6
        if (left + width > vw - 8) left = Math.max(8, vw - width - 8)
        if (left < 8) left = 8
        var top = rect.top - 6
        if (top + maxHeight > vh - 8) top = vh - 8 - maxHeight
        if (top < 8) top = 8

        var children = []
        children.push(h('div', { key: 'title', className: 'dsh-st-sub-title' },
          currentId === null ? TEXT.workspace : TEXT.current + '：' + currentTitle))
        if (error !== null) {
          children.push(h('div', { key: 'err', className: 'dsh-st-muted' }, TEXT.failed))
        } else if (data === null) {
          children.push(h('div', { key: 'loading', className: 'dsh-st-muted' }, TEXT.loading))
        } else if (others.length === 0) {
          children.push(h('div', { key: 'empty', className: 'dsh-st-muted' }, TEXT.empty))
        } else {
          others.forEach(function (workspace) {
            children.push(h('button', {
              key: 'ws-' + workspace.id,
              type: 'button',
              disabled: moving !== null,
              onClick: function () {
                setMoving(workspace.id)
                callApi('move-workspace', { sessionId: sessionId, workspaceId: workspace.id })
                  .then(function (payload) {
                    hide()
                    if (setMenuOpen !== null) setMenuOpen(false)
                    if (payload !== null && payload !== undefined && payload.queued === true) {
                      window.alert(TEXT.moveQueued)
                    }
                    reloadPage()
                  })
                  .catch(function (reason) {
                    setMoving(null)
                    setError(reason)
                    console.error('dsh-session-tools: move-workspace', reason)
                  })
              }
            },
              h('span', { className: 'dsh-st-sub-name' },
                moving === workspace.id ? TEXT.moving : (workspace.title || workspace.path || workspace.id)),
              workspace.path !== undefined && workspace.path !== null && workspace.path.length > 0
                ? h('span', { className: 'dsh-st-sub-path' }, workspace.path)
                : null))
          })
        }

        var panel = h('div', {
          className: 'dsh-st-sub',
          role: 'menu',
          ref: subRef,
          style: { left: left + 'px', top: top + 'px', width: width + 'px', maxHeight: maxHeight + 'px' },
          onPointerEnter: clearClose,
          onPointerLeave: scheduleClose,
          onMouseDown: function (event) {
            event.stopPropagation()
          }
        }, children)
        submenu = ReactDOM !== null && typeof ReactDOM.createPortal === 'function'
          ? ReactDOM.createPortal(panel, document.body)
          : panel
      }

      return h('div', {
        ref: rowRef,
        onPointerEnter: show,
        onPointerLeave: scheduleClose
      },
      h(Row, {
        caret: true,
        onPointerEnter: show,
        onPointerLeave: scheduleClose,
        onSelect: function (event) {
          if (event && typeof event.preventDefault === 'function') event.preventDefault()
          if (open) hide()
          else show()
        }
      }, TEXT.workspace),
      submenu)
    }

    // ---------------------------------------------------------------- 删除

    function openDeleteDialog(title, onConfirm) {
      var mask = document.createElement('div')
      mask.className = 'dsh-st-mask'
      var dialog = document.createElement('div')
      dialog.className = 'dsh-st-dialog'
      dialog.setAttribute('role', 'dialog')
      dialog.setAttribute('aria-modal', 'true')

      var heading = document.createElement('h3')
      heading.textContent = TEXT.dialogTitle
      var body = document.createElement('p')
      body.textContent = TEXT.dialogBody(title)
      var errorLine = document.createElement('p')
      errorLine.className = 'dsh-st-dialog-err'
      errorLine.style.display = 'none'
      var foot = document.createElement('div')
      foot.className = 'dsh-st-dialog-foot'
      var label = document.createElement('label')
      label.className = 'dsh-st-check'
      var box = document.createElement('input')
      box.type = 'checkbox'
      var skipText = document.createElement('span')
      skipText.textContent = TEXT.skip
      label.appendChild(box)
      label.appendChild(skipText)
      var cancel = document.createElement('button')
      cancel.type = 'button'
      cancel.className = 'dsh-st-btn'
      cancel.textContent = TEXT.cancel
      var confirm = document.createElement('button')
      confirm.type = 'button'
      confirm.className = 'dsh-st-btn dsh-st-btn-danger'
      confirm.textContent = TEXT.confirmDelete
      foot.appendChild(label)
      foot.appendChild(cancel)
      foot.appendChild(confirm)
      dialog.appendChild(heading)
      dialog.appendChild(body)
      dialog.appendChild(errorLine)
      dialog.appendChild(foot)

      function close() {
        document.removeEventListener('keydown', onKey, true)
        if (mask.parentNode !== null) mask.parentNode.removeChild(mask)
      }
      function onKey(event) {
        if (event.key === 'Escape') {
          event.stopPropagation()
          close()
        }
      }
      cancel.addEventListener('click', close)
      mask.addEventListener('pointerdown', function (event) {
        if (event.target === mask) close()
      })
      confirm.addEventListener('click', function () {
        if (box.checked) writeSkip()
        confirm.disabled = true
        confirm.textContent = TEXT.working
        onConfirm().then(close).catch(function (reason) {
          confirm.disabled = false
          confirm.textContent = TEXT.confirmDelete
          errorLine.textContent = reason && reason.code === 'session/active'
            ? TEXT.queued
            : String(reason && reason.message ? reason.message : reason)
          errorLine.style.display = ''
        })
      })
      document.addEventListener('keydown', onKey, true)
      document.body.appendChild(mask)
      mask.appendChild(dialog)
      confirm.focus()
    }

    function DeleteRow(props) {
      var sessionId = props.sessionId
      var title = props.displayTitle || sessionId
      var setMenuOpen = useMenuSetter(props)
      var busyState = react.useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]

      function run() {
        setBusy(true)
        return callApi('delete', { sessionId: sessionId }).then(function (payload) {
          if (setMenuOpen !== null) setMenuOpen(false)
          if (payload !== null && payload !== undefined && payload.queued === true) {
            window.alert(TEXT.queued)
          }
          reloadPage()
        }).catch(function (reason) {
          setBusy(false)
          console.error('dsh-session-tools: delete', reason)
          throw reason
        })
      }

      function activate(event) {
        if (event && typeof event.preventDefault === 'function') event.preventDefault()
        if (busy) return
        if (setMenuOpen !== null) setMenuOpen(false)
        if (readSkip()) {
          run().catch(function () {})
          return
        }
        openDeleteDialog(title, run)
      }

      return h('div', null,
        h('div', { className: 'dsh-st-sep', role: 'separator' }),
        h(Row, { danger: true, onSelect: activate }, busy ? TEXT.working : TEXT.remove))
    }

    // ---------------------------------------------------------------- 热加载

    function moduleState() {
      var state = window[STATE_KEY]
      if (state === undefined || state === null) {
        state = { disposers: [], timer: null, build: null, ctx: null, visibility: null }
        window[STATE_KEY] = state
      }
      return state
    }

    function disposeAll(state) {
      for (var index = 0; index < state.disposers.length; index += 1) {
        try {
          state.disposers[index]()
        } catch (error) {
          // 已释放。
        }
      }
      state.disposers = []
    }

    function register(state, ctx, id, order, component) {
      ctx.slots.inject(SLOT, function () {
        var dispose = ctx.slots.register({ name: SLOT, id: id, order: order }, component)
        state.disposers.push(dispose)
        return dispose
      })
    }

    function reloadClient(state) {
      var realLoader = window.__ModuleLoader__
      var captured = null
      var script = document.createElement('script')
      script.src = CLIENT_URL + '?t=' + Date.now()
      window.__ModuleLoader__ = {
        load: function (mod) {
          captured = mod
        }
      }
      function restore() {
        window.__ModuleLoader__ = realLoader
      }
      script.onload = function () {
        restore()
        if (captured === null || typeof captured.factory !== 'function') {
          return
        }
        try {
          var mod = captured.factory(require)
          var next = mod && (mod.apply || (mod.default && mod.default.apply))
          if (typeof next !== 'function') return
          disposeAll(state)
          next(state.ctx)
        } catch (error) {
          console.error('dsh-session-tools: hot reload failed', error)
        }
      }
      script.onerror = function () {
        restore()
        console.error('dsh-session-tools: hot reload fetch failed')
      }
      document.head.appendChild(script)
    }

    function startBuildWatch(state) {
      if (state.timer !== null) clearInterval(state.timer)
      if (state.visibility !== null) {
        document.removeEventListener('visibilitychange', state.visibility)
        state.visibility = null
      }
      function check() {
        // 页面在后台时不打请求：热加载只在用户看得到的页面上有意义。
        if (document.hidden === true) return
        fetch(BUILD_URL, { cache: 'no-store' }).then(function (response) {
          return response.ok ? response.json() : null
        }).then(function (payload) {
          if (payload === null || typeof payload.build !== 'string') return
          if (state.build === null) {
            state.build = payload.build
            return
          }
          if (state.build !== payload.build) {
            state.build = payload.build
            reloadClient(state)
          }
        }).catch(function () {
          // 宿主还没升级到带 /api/build 的版本，或此刻不可用；下次再试。
        })
      }
      state.timer = setInterval(check, 2500)
      state.visibility = function () {
        if (document.hidden !== true) check()
      }
      document.addEventListener('visibilitychange', state.visibility)
      check()
    }

    function apply(ctx) {
      var state = moduleState()
      state.ctx = ctx
      disposeAll(state)
      ensureStyles()
      register(state, ctx, 'session-tools.workspace', 455, WorkspaceAdjustRow)
      register(state, ctx, 'session-tools.delete', 600, DeleteRow)
      startBuildWatch(state)
    }

    var module = { exports: {} }
    module.exports.apply = apply
    module.exports.inject = ['slots']
    return module.exports
  }
})
