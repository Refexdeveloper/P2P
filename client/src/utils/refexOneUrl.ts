/** RefexOne portal */
export const DEFAULT_REFEXONE_URL = 'https://refexone.com';

/** Live P2P app (RelayState after SSO). */
export const DEFAULT_P2P_APP_URL = 'https://p2p-backend-645830234926.asia-south1.run.app';

/** RefexOne SAML App ID for P2P — set in code, not env */
export const DEFAULT_REFEXONE_SAML_APP_ID = 'bcc7387a-613a-4607-ae97-028fbdf5dd3b';

export function getRefexOneUrl(): string {
  return DEFAULT_REFEXONE_URL;
}

export type RefexOneSsoConfig = {
  ssoUrl?: string | null;
  samlAppId?: string | null;
  refexoneUrl?: string;
  saml?: { appId?: string | null; ssoUrl?: string | null };
};

function publicP2pOrigin(): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : DEFAULT_P2P_APP_URL;
  if (/localhost|127\.0\.0\.1/i.test(origin)) return DEFAULT_P2P_APP_URL;
  return origin.replace(/\/$/, '');
}

/** Safe return URL after SSO (never /login — that would loop). */
export function getSamlReturnUrl(redirectPath?: string): string {
  const origin = publicP2pOrigin();
  const raw = String(redirectPath || '').trim();
  if (!raw || raw.startsWith('http')) {
    if (raw.startsWith('http')) {
      try {
        const u = new URL(raw);
        const allowed =
          u.origin === origin ||
          u.origin === DEFAULT_P2P_APP_URL ||
          u.origin === (typeof window !== 'undefined' ? window.location.origin : '');
        if (allowed && u.pathname !== '/login' && u.pathname !== '/admin/login') {
          if (/localhost|127\.0\.0\.1/i.test(u.hostname)) {
            return `${DEFAULT_P2P_APP_URL}${u.pathname}${u.search}${u.hash}`;
          }
          return u.toString();
        }
      } catch {
        /* fall through */
      }
    }
    return `${origin}/`;
  }
  const path = raw.startsWith('/') ? raw : `/${raw}`;
  if (path === '/login' || path === '/admin/login' || path.startsWith('/auth/refexone')) {
    return `${origin}/`;
  }
  return `${origin}${path}`;
}

/**
 * https://refexone.com/api/saml/{APP_ID}/sso?RelayState={return_url}
 */
export function buildRefexOneSamlSsoUrl(
  _cfg: RefexOneSsoConfig | null | undefined,
  returnUrl: string
): string {
  const web = DEFAULT_REFEXONE_URL.replace(/\/$/, '');
  const appId = DEFAULT_REFEXONE_SAML_APP_ID;
  return `${web}/api/saml/${encodeURIComponent(appId)}/sso?RelayState=${encodeURIComponent(returnUrl)}`;
}

/** Unauthenticated users go to the SIPL company login. */
export function getUnauthenticatedSsoUrl(returnPath?: string): string {
  const raw = String(returnPath || '').trim();
  const path = raw.startsWith('/') ? raw : raw ? `/${raw}` : '';
  if (!path || path === '/' || path.startsWith('/login') || path.startsWith('/admin/login')) {
    return '/login';
  }
  return `/login?redirect=${encodeURIComponent(path)}`;
}

let loggingOut = false;

/** True while logout is navigating away, so SSO does not sign the user back in. */
export function isLoggingOut(): boolean {
  return loggingOut;
}

export function markLoggingOut(): void {
  loggingOut = true;
}

/** Full-page navigate to SIPL company login after logout. */
export function goToRefexOne(): void {
  markLoggingOut();
  window.location.replace('/login');
}

/** Full-page navigate to SIPL company login. */
export function goToRefexOneSamlSso(url?: string): void {
  const target = String(url || '');
  if (target.startsWith('/login')) {
    window.location.replace(target);
    return;
  }
  window.location.replace(getUnauthenticatedSsoUrl());
}

const SSO_BOUNCE_KEY = 'p2p_sso_bounce';

/** True when this tab already returned from SIPL One without a P2P session. */
export function ssoBouncePending(): boolean {
  try {
    return sessionStorage.getItem(SSO_BOUNCE_KEY) === '1';
  } catch {
    return false;
  }
}

export function markSsoBounce(): void {
  try {
    sessionStorage.setItem(SSO_BOUNCE_KEY, '1');
  } catch {
    /* ignore */
  }
}

export function clearSsoBounce(): void {
  try {
    sessionStorage.removeItem(SSO_BOUNCE_KEY);
  } catch {
    /* ignore */
  }
}
