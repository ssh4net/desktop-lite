import type { ISerializableMenuItem } from '../lib/menu-item'

let lastPointerX = 120
let lastPointerY = 120

if (typeof window !== 'undefined') {
  const track = (ev: MouseEvent) => {
    lastPointerX = ev.clientX
    lastPointerY = ev.clientY
  }
  window.addEventListener('contextmenu', track, true)
  window.addEventListener('mousedown', track, true)
}

let activeDismiss: (() => void) | null = null

function cleanLabel(label?: string): string {
  return (label ?? '').replace(/&([^&])/g, '$1').replace(/&&/g, '&')
}

function buildPanel(
  items: ReadonlyArray<ISerializableMenuItem>,
  prefix: ReadonlyArray<number>,
  onPick: (indices: ReadonlyArray<number>) => void,
  onOpenSubmenu: (
    panel: HTMLDivElement | null,
    anchorRect: DOMRect,
    subItems: ReadonlyArray<ISerializableMenuItem>,
    subPrefix: ReadonlyArray<number>
  ) => void
): HTMLDivElement {
  const panel = document.createElement('div')
  panel.setAttribute('role', 'menu')
  Object.assign(panel.style, {
    position: 'fixed',
    zIndex: '999999',
    minWidth: '200px',
    maxWidth: '340px',
    padding: '4px 0',
    background: 'var(--background-color, #ffffff)',
    color: 'var(--text-color, #24292f)',
    border: '1px solid var(--box-border-color, rgba(0, 0, 0, 0.18))',
    borderRadius: '6px',
    boxShadow: '0 6px 20px rgba(0, 0, 0, 0.25)',
    fontFamily: 'var(--font-family-sans-serif, system-ui, sans-serif)',
    fontSize: 'var(--font-size, 12px)',
    userSelect: 'none',
  })

  items.forEach((item, index) => {
    if (item.type === 'separator') {
      const hr = document.createElement('div')
      Object.assign(hr.style, {
        height: '1px',
        margin: '4px 0',
        background: 'var(--box-border-color, rgba(0, 0, 0, 0.12))',
      })
      panel.appendChild(hr)
      return
    }

    const enabled = item.enabled !== false
    const hasSubmenu = Array.isArray(item.submenu) && item.submenu.length > 0
    const row = document.createElement('button')
    row.type = 'button'
    row.disabled = !enabled
    row.setAttribute('role', 'menuitem')
    Object.assign(row.style, {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      width: '100%',
      padding: '5px 14px',
      border: 'none',
      background: 'transparent',
      color: enabled
        ? 'var(--text-color, #24292f)'
        : 'var(--text-secondary-color, #8c959f)',
      textAlign: 'left',
      cursor: enabled ? 'pointer' : 'default',
      fontSize: 'inherit',
      fontFamily: 'inherit',
    })

    const left = document.createElement('span')
    const checkPrefix =
      item.type === 'checkbox' ? (item.checked ? '✓ ' : '   ') : ''
    left.textContent = `${checkPrefix}${cleanLabel(item.label)}`
    row.appendChild(left)

    if (hasSubmenu) {
      const arrow = document.createElement('span')
      arrow.textContent = '▸'
      arrow.style.marginLeft = '12px'
      row.appendChild(arrow)
    }

    row.addEventListener('mouseenter', () => {
      if (enabled) {
        row.style.background =
          'var(--box-selected-active-background-color, #0969da)'
        row.style.color = 'var(--box-selected-active-text-color, #ffffff)'
      }
      if (enabled && hasSubmenu && item.submenu) {
        onOpenSubmenu(panel, row.getBoundingClientRect(), item.submenu, [
          ...prefix,
          index,
        ])
      } else {
        onOpenSubmenu(null, row.getBoundingClientRect(), [], [])
      }
    })

    row.addEventListener('mouseleave', () => {
      row.style.background = 'transparent'
      row.style.color = enabled
        ? 'var(--text-color, #24292f)'
        : 'var(--text-secondary-color, #8c959f)'
    })

    row.addEventListener('click', ev => {
      ev.stopPropagation()
      if (!enabled || hasSubmenu) {
        return
      }
      onPick([...prefix, index])
    })

    panel.appendChild(row)
  })

  return panel
}

function getMenuMountTarget(): HTMLElement {
  // Native `<dialog>` modals live in the browser top layer and mark the rest
  // of `document.body` inert, so contextual menus opened from inside a dialog
  // (e.g. Options → Accounts → Add account) must mount inside the topmost open
  // `<dialog>` to paint above it and receive pointer events.
  const openDialogs = document.querySelectorAll('dialog[open]')
  if (openDialogs.length > 0) {
    return openDialogs[openDialogs.length - 1] as HTMLElement
  }
  return document.body
}

/**
 * Measure the true containing-block origin for a `position: fixed` element
 * mounted inside `mountTarget`. Setting `left: 0; top: 0` and reading
 * `getBoundingClientRect()` works accurately regardless of whether the parent
 * `<dialog>` currently has a CSS `transform` (which creates a containing block)
 * or `transform: none` (e.g. under `prefers-reduced-motion`, where fixed
 * positioning stays viewport-relative).
 */
function measureFixedOrigin(el: HTMLElement): {
  readonly left: number
  readonly top: number
} {
  el.style.left = '0px'
  el.style.top = '0px'
  const zeroRect = el.getBoundingClientRect()
  return { left: zeroRect.left, top: zeroRect.top }
}

function positionPanel(
  panel: HTMLDivElement,
  viewportX: number,
  viewportY: number
): void {
  const origin = measureFixedOrigin(panel)
  const rect = panel.getBoundingClientRect()
  const maxX = Math.max(4, window.innerWidth - rect.width - 6)
  const maxY = Math.max(4, window.innerHeight - rect.height - 6)
  const clampedX = Math.min(Math.max(4, viewportX), maxX)
  const clampedY = Math.min(Math.max(4, viewportY), maxY)
  panel.style.left = `${clampedX - origin.left}px`
  panel.style.top = `${clampedY - origin.top}px`
}

export function showDomContextMenu(
  items: ReadonlyArray<ISerializableMenuItem>
): Promise<ReadonlyArray<number> | null> {
  if (typeof document === 'undefined' || items.length === 0) {
    return Promise.resolve(null)
  }

  activeDismiss?.()

  return new Promise(resolve => {
    const mountTarget = getMenuMountTarget()

    const backdrop = document.createElement('div')
    Object.assign(backdrop.style, {
      position: 'fixed',
      left: '0px',
      top: '0px',
      width: '100vw',
      height: '100vh',
      zIndex: '2147483646',
      background: 'transparent',
    })

    let subPanel: HTMLDivElement | null = null
    let settled = false

    const cleanup = (result: ReadonlyArray<number> | null) => {
      if (settled) {
        return
      }
      settled = true
      activeDismiss = null
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onBlur)
      subPanel?.remove()
      rootPanel.remove()
      backdrop.remove()
      resolve(result)
    }

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        cleanup(null)
      }
    }
    const onBlur = () => cleanup(null)

    const onOpenSubmenu = (
      _parent: HTMLDivElement | null,
      anchorRect: DOMRect,
      subItems: ReadonlyArray<ISerializableMenuItem>,
      subPrefix: ReadonlyArray<number>
    ) => {
      subPanel?.remove()
      subPanel = null
      if (subItems.length === 0) {
        return
      }
      subPanel = buildPanel(
        subItems,
        subPrefix,
        indices => cleanup(indices),
        () => {}
      )
      subPanel.style.zIndex = '2147483647'
      mountTarget.appendChild(subPanel)
      const x =
        anchorRect.right + 200 > window.innerWidth
          ? anchorRect.left - subPanel.getBoundingClientRect().width
          : anchorRect.right - 2
      positionPanel(subPanel, x, anchorRect.top)
    }

    const rootPanel = buildPanel(
      items,
      [],
      indices => cleanup(indices),
      onOpenSubmenu
    )
    rootPanel.style.zIndex = '2147483647'

    backdrop.addEventListener('mousedown', ev => {
      ev.stopPropagation()
      cleanup(null)
    })
    backdrop.addEventListener('contextmenu', ev => {
      ev.preventDefault()
      ev.stopPropagation()
      cleanup(null)
    })

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onBlur)
    activeDismiss = () => cleanup(null)

    mountTarget.appendChild(backdrop)
    const backdropOrigin = measureFixedOrigin(backdrop)
    backdrop.style.left = `${-backdropOrigin.left}px`
    backdrop.style.top = `${-backdropOrigin.top}px`

    mountTarget.appendChild(rootPanel)
    positionPanel(rootPanel, lastPointerX, lastPointerY)
  })
}
