/**
 * Zero-dependency mobile navigation drawer controller (Issue #105).
 * Shared across all 5 HTML pages via src/partials/footer.html.
 */

const boundControllers = new WeakMap();

/**
 * Initializes the mobile hamburger navigation toggle inside `root`.
 * Idempotent: calling twice on the same toggle returns the existing controller.
 *
 * @param {Document|HTMLElement|null} [root]
 * @returns {{ destroy: () => void, setOpen: (open: boolean) => void, isOpen: () => boolean }}
 */
export function initNavMenu(root = (typeof document !== 'undefined' ? document : null)) {
  const noop = { destroy: () => {}, setOpen: () => {}, isOpen: () => false };
  if (!root || typeof root.querySelector !== 'function') return noop;

  const toggle = root.querySelector('#nav-menu-toggle');
  const navLinks = root.querySelector('#primary-nav-links');
  if (!toggle || !navLinks) return noop;

  if (boundControllers.has(toggle)) {
    return boundControllers.get(toggle);
  }

  const shell = root.querySelector('[data-nav-shell]') || toggle.parentElement || null;
  const iconEl = typeof toggle.querySelector === 'function' ? toggle.querySelector('.nav-menu-icon') : null;
  const doc = root.nodeType === 9 ? root : (root.ownerDocument || (typeof document !== 'undefined' ? document : null));
  const win = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);

  let expanded = toggle.getAttribute('aria-expanded') === 'true';

  const setOpen = (open) => {
    expanded = Boolean(open);
    toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    if (navLinks.classList) navLinks.classList.toggle('is-open', expanded);
    if (shell && shell.classList) shell.classList.toggle('nav-open', expanded);
    if (iconEl) iconEl.textContent = expanded ? '✕' : '☰';
  };

  const isOpen = () => expanded;

  const onToggleClick = () => {
    setOpen(!expanded);
  };

  const onDocKeyDown = (e) => {
    if (e && e.key === 'Escape' && expanded) {
      setOpen(false);
      if (typeof toggle.focus === 'function') toggle.focus();
    }
  };

  const onDocClick = (e) => {
    if (!expanded) return;
    const target = e ? e.target : null;
    if (!target) return;
    if (shell && typeof shell.contains === 'function' && shell.contains(target)) return;
    if (target === toggle || (typeof toggle.contains === 'function' && toggle.contains(target))) return;
    if (target === navLinks || (typeof navLinks.contains === 'function' && navLinks.contains(target))) return;
    setOpen(false);
  };

  const onNavClick = (e) => {
    if (!expanded) return;
    const target = e ? e.target : null;
    if (!target) return;
    const link = typeof target.closest === 'function' ? target.closest('.nav-link, a') : null;
    if (link) setOpen(false);
  };

  const mql = win && typeof win.matchMedia === 'function' ? win.matchMedia('(min-width: 768px)') : null;
  const onMediaChange = (e) => {
    if (e && e.matches && expanded) setOpen(false);
  };
  const onWinResize = () => {
    if (win && typeof win.innerWidth === 'number' && win.innerWidth >= 768 && expanded) {
      setOpen(false);
    }
  };

  toggle.addEventListener('click', onToggleClick);
  navLinks.addEventListener('click', onNavClick);
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('keydown', onDocKeyDown);
    doc.addEventListener('click', onDocClick);
  }
  if (mql) {
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onMediaChange);
    } else if (typeof mql.addListener === 'function') {
      mql.addListener(onMediaChange);
    }
  } else if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('resize', onWinResize);
  }

  // Ensure initial DOM state matches aria-expanded
  setOpen(expanded);

  const destroy = () => {
    toggle.removeEventListener('click', onToggleClick);
    navLinks.removeEventListener('click', onNavClick);
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('keydown', onDocKeyDown);
      doc.removeEventListener('click', onDocClick);
    }
    if (mql) {
      if (typeof mql.removeEventListener === 'function') {
        mql.removeEventListener('change', onMediaChange);
      } else if (typeof mql.removeListener === 'function') {
        mql.removeListener(onMediaChange);
      }
    } else if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('resize', onWinResize);
    }
    boundControllers.delete(toggle);
  };

  const controller = { destroy, setOpen, isOpen };
  boundControllers.set(toggle, controller);
  return controller;
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initNavMenu(document), { once: true });
  } else {
    initNavMenu(document);
  }
}
