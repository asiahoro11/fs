import { useSyncExternalStore } from 'react';

export type Route =
  | { page: 'folder'; id: string | null } // null = my root
  | { page: 'shared' }
  | { page: 'trash' }
  | { page: 'groups' }
  | { page: 'agent' }
  | { page: 'admin' }
  | { page: 'recovery' }
  | { page: 'edit'; id: string }
  | { page: 'public'; token: string }
  | { page: 'reset' };

export function parse(path: string): Route {
  const seg = path.split('/').filter(Boolean).map(decodeURIComponent);
  if (seg[0] === 'f' && seg[1]) return { page: 'folder', id: seg[1] };
  if (seg[0] === 'shared') return { page: 'shared' };
  if (seg[0] === 'trash') return { page: 'trash' };
  if (seg[0] === 'groups') return { page: 'groups' };
  if (seg[0] === 'agent' && seg.length === 1) return { page: 'agent' };
  if (seg[0] === 'admin' || (seg[0] === 'agent' && seg[1] === 'admin')) return { page: 'admin' };
  if (seg[0] === 'recovery') return { page: 'recovery' };
  if (seg[0] === 'edit' && seg[1]) return { page: 'edit', id: seg[1] };
  if (seg[0] === 'reset-password') return { page: 'reset' };
  if (seg[0] === 's' && seg[1]) return { page: 'public', token: seg[1] };
  return { page: 'folder', id: null };
}

const listeners = new Set<() => void>();
window.addEventListener('popstate', () => listeners.forEach((l) => l()));

/**
 * In-app navigation guard (e.g. unsaved editor changes). The handler gets the target and returns
 * true to BLOCK it; it is then responsible for calling `navigate(to, true)` later if the user agrees.
 * Browser back/forward and reloads are not covered here (reloads use `beforeunload`).
 */
let guard: ((to: string) => boolean) | null = null;
export function setNavigationGuard(fn: ((to: string) => boolean) | null): void {
  guard = fn;
}

export function navigate(to: string, force = false): void {
  if (to === location.pathname) return;
  if (!force && guard?.(to)) return;
  history.pushState(null, '', to);
  listeners.forEach((l) => l());
}

export const hrefFor = (r: Route): string =>
  r.page === 'folder' ? (r.id ? `/f/${r.id}` : '/') : r.page === 'public' ? `/s/${r.token}` : r.page === 'edit' ? `/edit/${r.id}` : `/${r.page}`;

export function usePath(): string {
  return useSyncExternalStore(
    (cb) => (listeners.add(cb), () => listeners.delete(cb)),
    () => location.pathname,
  );
}
