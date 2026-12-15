import { FormEvent, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { resolvePostLoginPath, useAuth } from '../../contexts/AuthContext';
import BrandLogo from '../../components/feature/BrandLogo';
import '../../styles/dashboard-fx.css';
import '../../styles/login-fx.css';

const DEMO_PASSWORD = 'demo1234';
const DEMO_LOGINS = [
  { label: 'Requester', email: 'requester@procure.com' },
  { label: 'L1 Manager', email: 'manager@procure.com' },
  { label: 'L2 Manager', email: 'prmanager@procure.com' },
  { label: 'CFO', email: 'cfo@procure.com' },
  { label: 'SCM Buyer', email: 'scm@procure.com' },
  { label: 'SCM Deepa', email: 'deepa.murthy@sipl.local' },
  { label: 'SCM Manager', email: 'rajeev.v@sipl.local' },
  { label: 'Accounts', email: 'accounts@procure.com' },
  { label: 'Accounts Manager', email: 'accountsmanager@procure.com' },
  { label: 'Vendor', email: 'vendor@procure.com' },
  { label: 'Admin', email: 'admin@procure.com' },
];

/** /login — SIPL company email and password. */
export default function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const { login, isAuthenticated, isLoading: authBootLoading, user } = useAuth();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');

  const redirectPath = (() => {
    const from = location.state?.from as { pathname?: string; search?: string } | undefined;
    const fromQuery = searchParams.get('redirect') || searchParams.get('returnUrl');
    if (fromQuery) return fromQuery;
    if (!from?.pathname) return undefined;
    return `${from.pathname}${from.search || ''}`;
  })();

  useEffect(() => {
    if (authBootLoading) return;
    if (isAuthenticated && user) {
      navigate(resolvePostLoginPath(user.role, user.navigation, redirectPath, user.email), {
        replace: true,
      });
    }
  }, [authBootLoading, isAuthenticated, user, redirectPath, navigate]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');

    if (!email.trim() || !password) {
      setError('Enter your email and password');
      return;
    }

    setIsLoading(true);
    try {
      await login(email.trim(), password, redirectPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed. Check your email and password.');
    } finally {
      setIsLoading(false);
    }
  };

  if (authBootLoading || (isAuthenticated && user)) {
    return (
      <div className="login-fx !flex items-center justify-center p-4">
        <div className="login-card text-center" role="status">
          <i className="ri-loader-4-line inline-block animate-spin text-3xl text-[#0f6b7a]" aria-hidden></i>
          <p className="mt-3 text-base font-semibold">Opening SIPL…</p>
        </div>
      </div>
    );
  }

  return (
    <div className="login-fx font-sans">
      <section className="login-scene">
        <div className="tfx-bubbles" aria-hidden="true">
          <i /><i /><i /><i /><i /><i /><i />
        </div>
        <div className="login-scene-copy">
          <h2>Every purchase, from request to payment</h2>
          <p>Raise purchase requests, follow approvals and track your orders in one place.</p>
        </div>
      </section>

      <main className="login-main">
        <div className="login-card">
          <div className="flex justify-center rounded-xl bg-black px-4 py-3">
            <BrandLogo showName={false} imgClassName="h-20 w-auto object-contain" />
          </div>
          <h1>Sign in to SIPL</h1>
          <p className="mt-2 text-[15px] text-[#3a4656]">Use your SIPL email and password</p>

          <form onSubmit={handleSubmit} className="mt-7 space-y-5">
            <div>
              <label htmlFor="login-email" className="login-label">
                Email
              </label>
              <div className="login-field">
                <i className="ri-mail-line" aria-hidden></i>
                <input
                  id="login-email"
                  type="email"
                  autoComplete="username"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="login-input"
                  placeholder="you@sipl.local"
                  required
                />
              </div>
            </div>

            <div>
              <label htmlFor="login-password" className="login-label">
                Password
              </label>
              <div className="login-field">
                <i className="ri-lock-line" aria-hidden></i>
                <input
                  id="login-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="login-input !pr-12"
                  placeholder="Enter password"
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  className="login-eye"
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  <i className={showPassword ? 'ri-eye-off-line' : 'ri-eye-line'} aria-hidden></i>
                </button>
              </div>
            </div>

            {error ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700"
              >
                <i className="ri-error-warning-line mt-px" aria-hidden></i>
                <p>{error}</p>
              </div>
            ) : null}

            <button type="submit" disabled={isLoading} className="tfx-btn primary login-submit">
              {isLoading ? (
                <>
                  <i className="ri-loader-4-line animate-spin" aria-hidden></i>
                  Signing in…
                </>
              ) : (
                <>
                  <i className="ri-login-circle-line text-lg" aria-hidden></i>
                  Sign in
                </>
              )}
            </button>
          </form>

          <div className="login-demo">
            <p className="text-sm font-semibold text-[#3a4656]">Demo logins</p>
            <div className="mt-3 flex flex-wrap gap-2">
              {DEMO_LOGINS.map((demo) => (
                <button
                  key={demo.email}
                  type="button"
                  title={demo.email}
                  aria-pressed={email === demo.email}
                  onClick={() => {
                    setEmail(demo.email);
                    setPassword(DEMO_PASSWORD);
                    setError('');
                  }}
                  className="login-chip"
                >
                  {demo.label}
                </button>
              ))}
            </div>
            <p className="mt-3 text-[13px] text-[#5f6b79]">Password for all demos: {DEMO_PASSWORD}</p>
          </div>

          <p className="mt-5 text-[13px] text-[#5f6b79]">
            Super Admin credentials?{' '}
            <Link to="/admin/login" className="login-link">
              Admin login
            </Link>
          </p>
        </div>
      </main>
    </div>
  );
}
