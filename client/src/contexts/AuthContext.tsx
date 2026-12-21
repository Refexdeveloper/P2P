import { createContext, useContext, useState, ReactNode, useEffect, useCallback } from 'react';
import { ensureNavigation } from '../constants/roleNavigation';
import { adminApi, authApi, AuthUser, NavItem } from '../services/api';
import { clearSsoBounce, goToRefexOne, markLoggingOut } from '../utils/refexOneUrl';
import { DINESH_DESIGNATION, DINESH_DISPLAY_NAME, MEET_DESIGNATION, getUserDesignation, isDineshUser, isMeetUser, isSrivathsUser } from '../utils/roleDisplay';

export type UserRole =
  | 'Requester'
  | 'HR'
  | 'HOD Approver'
  | 'CFO'
  | 'Functional Team'
  | 'SCM Buyer'
  | 'QA Inspector'
  | 'Legal'
  | 'Accounts Payable'
  | 'Accounts Manager'
  | 'Vendor'
  | 'Governance Admin'
  | 'PR Manager'
  | 'Tech Evaluator'
  | 'SCM Manager'
  | 'Super Admin';

interface User {
  id: number;
  name: string;
  email: string;
  role: UserRole;
  displayRole?: string;
  departmentId?: number | null;
  departmentName?: string | null;
  entityId?: number | null;
  entityName?: string | null;
  entityCode?: string | null;
  isSuperAdmin: boolean;
  permissions: string[];
  navigation: NavItem[];
}

interface AuthContextType {
  user: User | null;
  token: string | null;
  login: (email: string, password: string, redirectPath?: string) => Promise<void>;
  loginWithRefexOne: (email: string, password: string, redirectPath?: string) => Promise<void>;
  loginWithRefexOneToken: (accessToken: string, redirectPath?: string) => Promise<void>;
  /** Apply an already-issued P2P JWT (e.g. after RefexOne SAML ACS) */
  completeSessionLogin: (p2pToken: string, redirectPath?: string) => Promise<void>;
  /** Super Admin: switch session to the selected user */
  loginAs: (userId: number) => Promise<void>;
  /** Restore the Super Admin session after login-as */
  restoreAdminSession: () => Promise<void>;
  isImpersonating: boolean;
  logout: () => void;
  refreshUser: () => Promise<void>;
  isAuthenticated: boolean;
  isLoading: boolean;
}

const ADMIN_SESSION_TOKEN_KEY = 'p2p_admin_token';
const ADMIN_SESSION_USER_KEY = 'p2p_admin_user';

function readImpersonating(): boolean {
  try {
    return Boolean(sessionStorage.getItem(ADMIN_SESSION_TOKEN_KEY));
  } catch {
    return false;
  }
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

/** Srivaths (L2 / Group CTO) login lands on My Tasks */
const EMAIL_HOME_OVERRIDES: Record<string, string> = {
  'srivaths.varadharajan@refex.co.in': '/tasks',
  'accounts_rgml_refexev@refex.co.in': '/accounts/invoice-verification',
  'tapas.s@refex.co.in': '/accounts/dashboard',
};

/** Starting page for each role after login */
export const ROLE_HOME: Partial<Record<UserRole, string>> = {
  Requester: '/requester/dashboard',
  HR: '/requester/dashboard',
  'PR Manager': '/tasks',
  CFO: '/dashboard',
  Vendor: '/vendor/dashboard',
  'Tech Evaluator': '/tech-evaluator/rfq-evaluation',
  'HOD Approver': '/tasks',
  'SCM Buyer': '/scm/purchase-requests',
  'SCM Manager': '/scm/manager-dashboard',
  'Accounts Payable': '/accounts/invoice-verification',
  'Accounts Manager': '/accounts/invoice-verification',
  'Functional Team': '/functional/evaluate-pr',
  'QA Inspector': '/grn',
  Legal: '/tasks',
  'Governance Admin': '/admin/user-permissions',
  'Super Admin': '/admin/user-permissions',
};

/** Roles that use the requester portal (dashboard / create PR / track PR). */
export function isRequesterPortalRole(role?: string | null): boolean {
  return role === 'Requester' || role === 'HR';
}

export function getRoleHomePath(role: UserRole, navigation?: NavItem[], email?: string): string {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (EMAIL_HOME_OVERRIDES[normalizedEmail]) {
    return EMAIL_HOME_OVERRIDES[normalizedEmail];
  }
  if (isSrivathsUser(email || normalizedEmail)) {
    return '/tasks';
  }
  const roleHome = ROLE_HOME[role];
  if (roleHome) return roleHome;
  if (navigation?.length) return navigation[0].path;
  return '/';
}

/** Prefer role home; only keep deep-links that aren't another role's dashboard or auth pages */
export function resolvePostLoginPath(
  role: UserRole,
  navigation: NavItem[] | undefined,
  redirectPath?: string,
  email?: string
): string {
  const roleHome = getRoleHomePath(role, navigation, email);
  if (!redirectPath) return roleHome;

  const pathname = redirectPath.split('?')[0] || '';
  if (
    !pathname ||
    pathname === '/' ||
    pathname === '/login' ||
    pathname === '/admin/login' ||
    pathname === '/home' ||
    pathname.startsWith('/auth/')
  ) {
    return roleHome;
  }

  const defaultRoleHome = ROLE_HOME[role];
  // Email-specific home (e.g. Srivaths → My Tasks) wins over generic role landing (/dashboard for CFO)
  if (defaultRoleHome && pathname === defaultRoleHome && roleHome !== defaultRoleHome) {
    return roleHome;
  }

  const otherHomes = new Set(
    Object.entries(ROLE_HOME)
      .filter(([r]) => r !== role)
      .map(([, path]) => path)
  );
  if (otherHomes.has(pathname)) return roleHome;

  return redirectPath;
}

function mapAuthUser(u: AuthUser): User {
  const role = u.role as UserRole;
  const mapped: User = {
    id: u.id,
    name: isDineshUser(u) ? DINESH_DISPLAY_NAME : u.name,
    email: u.email,
    role,
    displayRole: isDineshUser(u)
      ? DINESH_DESIGNATION
      : isMeetUser(u)
        ? MEET_DESIGNATION
        : isSrivathsUser(u)
          ? getUserDesignation({ role, email: u.email, name: u.name })
          : String(u.displayRole || '').trim() ||
            getUserDesignation({ role, email: u.email, name: u.name, displayRole: u.displayRole }),
    departmentId: u.departmentId,
    departmentName: u.departmentName,
    entityId: u.entityId ?? null,
    entityName: u.entityName ?? null,
    entityCode: u.entityCode ?? null,
    isSuperAdmin: Boolean(u.isSuperAdmin),
    permissions: u.permissions || [],
    navigation: ensureNavigation(role, u.navigation, u.email),
  };
  return mapped;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isImpersonating, setIsImpersonating] = useState(readImpersonating);

  const persistUser = (mapped: User, newToken?: string) => {
    setUser(mapped);
    if (newToken) {
      setToken(newToken);
      localStorage.setItem('p2p_token', newToken);
    }
    localStorage.setItem('p2p_user', JSON.stringify(mapped));
  };

  const redirectByRole = useCallback((role: UserRole, navigation?: NavItem[], redirectPath?: string, email?: string) => {
    const path = resolvePostLoginPath(role, navigation, redirectPath, email);
    if (typeof window.REACT_APP_NAVIGATE === 'function') {
      window.REACT_APP_NAVIGATE(path, { replace: true });
    }
  }, []);

  const refreshUser = useCallback(async () => {
    const res = await authApi.me();
    const mapped = mapAuthUser(res.user);
    persistUser(mapped);
  }, []);

  useEffect(() => {
    const bootstrap = async () => {
      // Auto SSO: RefexOne / SAML opens P2P with token on any route.
      // A fresh token in the URL must win over a stored session that no longer works.
      const params = new URLSearchParams(window.location.search);
      const hash = window.location.hash.replace(/^#/, '');
      const hashParams = new URLSearchParams(
        hash.includes('?') ? hash.split('?')[1] : hash.includes('=') ? hash : ''
      );
      let storedSso: string | null = null;
      let storedSsoUser: string | null = null;
      try {
        storedSso =
          sessionStorage.getItem('p2p_sso_token') || localStorage.getItem('p2p_sso_token');
        storedSsoUser =
          sessionStorage.getItem('p2p_sso_user') || localStorage.getItem('p2p_sso_user');
      } catch {
        storedSso = null;
        storedSsoUser = null;
      }
      const p2pToken =
        params.get('p2p_token') ||
        params.get('p2pToken') ||
        hashParams.get('p2p_token') ||
        storedSso;
      const refexToken =
        params.get('access_token') ||
        params.get('accessToken') ||
        params.get('token') ||
        params.get('refexone_token') ||
        hashParams.get('access_token') ||
        hashParams.get('token');

      if (p2pToken) {
        try {
          localStorage.setItem('p2p_token', p2pToken);
          setToken(p2pToken);
          let mapped: ReturnType<typeof mapAuthUser> | null = null;
          if (storedSsoUser) {
            try {
              mapped = mapAuthUser(JSON.parse(storedSsoUser) as AuthUser);
              persistUser(mapped, p2pToken);
            } catch {
              mapped = null;
            }
          }
          if (!mapped) {
            const res = await authApi.me();
            mapped = mapAuthUser(res.user);
            persistUser(mapped, p2pToken);
          }
          setIsLoading(false);
          clearSsoBounce();
          try {
            sessionStorage.removeItem('p2p_sso_token');
            localStorage.removeItem('p2p_sso_token');
            sessionStorage.removeItem('p2p_sso_user');
            localStorage.removeItem('p2p_sso_user');
          } catch {
            // ignore
          }
          params.delete('p2p_token');
          params.delete('p2pToken');
          // Keep deep-link query (prId, action) so L2/HOD email Approve/Reject/Send Back opens the popup on first click
          const clean = `${window.location.pathname}${params.toString() ? `?${params}` : ''}`;
          window.history.replaceState({}, '', clean);
          redirectByRole(mapped.role, mapped.navigation, clean, mapped.email);
          if (storedSsoUser) {
            authApi
              .me()
              .then((res) => persistUser(mapAuthUser(res.user), p2pToken))
              .catch(() => undefined);
          }
        } catch {
          localStorage.removeItem('p2p_token');
          localStorage.removeItem('p2p_user');
          setToken(null);
          setUser(null);
        }
      } else if (refexToken) {
        try {
          const res = await authApi.loginWithRefexOneToken(refexToken);
          const mapped = mapAuthUser(res.user);
          persistUser(mapped, res.token);
          clearSsoBounce();
          ['access_token', 'accessToken', 'token', 'refexone_token', 'refexoneToken'].forEach((key) => {
            params.delete(key);
          });
          const clean = `${window.location.pathname}${params.toString() ? `?${params}` : ''}`;
          window.history.replaceState({}, '', clean);
          redirectByRole(mapped.role, mapped.navigation, clean, mapped.email);
        } catch {
          // Login / launch page will show a clearer error
        }
      }

      const storedToken = localStorage.getItem('p2p_token');
      const storedUser = localStorage.getItem('p2p_user');
      if (storedToken && storedUser && storedToken !== p2pToken) {
        setToken(storedToken);
        try {
          const parsed = JSON.parse(storedUser) as AuthUser;
          setUser(mapAuthUser(parsed));
        } catch {
          setUser(null);
        }
        try {
          const res = await authApi.me();
          persistUser(mapAuthUser(res.user));
          clearSsoBounce();
        } catch {
          localStorage.removeItem('p2p_token');
          localStorage.removeItem('p2p_user');
          setToken(null);
          setUser(null);
        }
      }

      setIsImpersonating(readImpersonating());
      setIsLoading(false);
    };

    bootstrap();
  }, [redirectByRole]);

  const completeLogin = (authUser: AuthUser, newToken: string, redirectPath?: string) => {
    const mapped = mapAuthUser(authUser);
    persistUser(mapped, newToken);
    clearSsoBounce();
    redirectByRole(mapped.role, mapped.navigation, redirectPath, mapped.email);
  };

  const login = async (email: string, password: string, redirectPath?: string) => {
    const { token: newToken, user: authUser } = await authApi.login(email, password);
    completeLogin(authUser, newToken, redirectPath);
  };

  const loginWithRefexOne = async (email: string, password: string, redirectPath?: string) => {
    const { token: newToken, user: authUser } = await authApi.loginWithRefexOneCredentials(
      email,
      password
    );
    completeLogin(authUser, newToken, redirectPath);
  };

  const loginWithRefexOneToken = async (accessToken: string, redirectPath?: string) => {
    const { token: newToken, user: authUser } = await authApi.loginWithRefexOneToken(accessToken);
    completeLogin(authUser, newToken, redirectPath);
  };

  const loginAs = async (userId: number) => {
    const currentToken = localStorage.getItem('p2p_token');
    const currentUser = localStorage.getItem('p2p_user');
    if (!currentToken || !user) throw new Error('Not signed in');
    const { token: newToken, user: authUser } = await adminApi.loginAsUser(userId);
    try {
      if (!sessionStorage.getItem(ADMIN_SESSION_TOKEN_KEY)) {
        sessionStorage.setItem(ADMIN_SESSION_TOKEN_KEY, currentToken);
        if (currentUser) sessionStorage.setItem(ADMIN_SESSION_USER_KEY, currentUser);
      }
    } catch {
      /* ignore */
    }
    setIsImpersonating(true);
    completeLogin(authUser, newToken);
  };

  const restoreAdminSession = async () => {
    let adminToken = '';
    try {
      adminToken = sessionStorage.getItem(ADMIN_SESSION_TOKEN_KEY) || '';
    } catch {
      adminToken = '';
    }
    if (!adminToken) throw new Error('No Super Admin session to restore');
    localStorage.setItem('p2p_token', adminToken);
    setToken(adminToken);
    const res = await authApi.me();
    try {
      sessionStorage.removeItem(ADMIN_SESSION_TOKEN_KEY);
      sessionStorage.removeItem(ADMIN_SESSION_USER_KEY);
    } catch {
      /* ignore */
    }
    setIsImpersonating(false);
    completeLogin(res.user, adminToken, '/admin/user-permissions');
  };

  const completeSessionLogin = async (p2pToken: string, redirectPath?: string) => {
    const cachedRaw = localStorage.getItem('p2p_user');
    if (cachedRaw && localStorage.getItem('p2p_token') === p2pToken) {
      try {
        const cached = mapAuthUser(JSON.parse(cachedRaw) as AuthUser);
        completeLogin(cached, p2pToken, redirectPath);
        authApi
          .me()
          .then((res) => persistUser(mapAuthUser(res.user), p2pToken))
          .catch(() => undefined);
        return;
      } catch {
        // cached profile was unreadable
      }
    }
    localStorage.setItem('p2p_token', p2pToken);
    setToken(p2pToken);
    const res = await authApi.me();
    completeLogin(res.user, p2pToken, redirectPath);
  };

  const logout = () => {
    markLoggingOut();
    setUser(null);
    setToken(null);
    localStorage.removeItem('p2p_token');
    localStorage.removeItem('p2p_user');
    try {
      sessionStorage.removeItem('p2p_sso_token');
      localStorage.removeItem('p2p_sso_token');
      sessionStorage.removeItem(ADMIN_SESSION_TOKEN_KEY);
      sessionStorage.removeItem(ADMIN_SESSION_USER_KEY);
    } catch {
      /* ignore */
    }
    setIsImpersonating(false);
    goToRefexOne();
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        login,
        loginWithRefexOne,
        loginWithRefexOneToken,
        completeSessionLogin,
        loginAs,
        restoreAdminSession,
        isImpersonating,
        logout,
        refreshUser,
        isAuthenticated: !!user && !!token,
        isLoading,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
