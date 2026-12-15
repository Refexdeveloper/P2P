import { FormEvent, useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { resolvePostLoginPath, useAuth } from '../../../contexts/AuthContext';
import BrandLogo from '../../../components/feature/BrandLogo';

/**
 * Local admin login — email/password against P2P auth.
 * /login also uses the same local credentials form on this branch.
 */
export default function AdminLoginPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { login, isAuthenticated, isLoading: authBootLoading, user } = useAuth();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');

  const redirectPath =
    searchParams.get('redirect') || searchParams.get('returnUrl') || undefined;

  useEffect(() => {
    if (authBootLoading) return;
    if (isAuthenticated && user) {
      navigate(resolvePostLoginPath(user.role, user.navigation, redirectPath, user.email), { replace: true });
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
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl border border-slate-200 shadow-lg p-10 max-w-md w-full text-center">
          <i className="ri-loader-4-line text-3xl text-[#1E88E5] animate-spin"></i>
          <h1 className="text-lg font-bold text-slate-900 mt-4">Opening SIPL…</h1>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-50 via-white to-white flex items-center justify-center p-4">
      <div className="w-full max-w-md">
        <div className="bg-white rounded-2xl shadow-xl border border-slate-200 p-8">
          <div className="text-center mb-7">
            <div className="mb-4 flex justify-center rounded-xl bg-black px-4 py-3">
              <BrandLogo imgClassName="h-20 w-auto object-contain" />
            </div>
            <h1 className="text-xl font-bold text-slate-900">Admin Login</h1>
            <p className="text-sm text-slate-600 mt-2">Sign in with your SIPL account credentials</p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="admin-email" className="block text-sm font-medium text-slate-700 mb-1.5">
                Email
              </label>
              <div className="relative">
                <i className="ri-mail-line absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"></i>
                <input
                  id="admin-email"
                  type="email"
                  autoComplete="username"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full pl-10 pr-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-[#1E88E5] focus:border-[#1E88E5] outline-none"
                  placeholder="you@sipl.local"
                  required
                />
              </div>
            </div>

            <div>
              <label htmlFor="admin-password" className="block text-sm font-medium text-slate-700 mb-1.5">
                Password
              </label>
              <div className="relative">
                <i className="ri-lock-line absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"></i>
                <input
                  id="admin-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full pl-10 pr-11 py-2.5 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-[#1E88E5] focus:border-[#1E88E5] outline-none"
                  placeholder="Enter password"
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  <i className={showPassword ? 'ri-eye-off-line' : 'ri-eye-line'}></i>
                </button>
              </div>
            </div>

            {error ? (
              <div className="bg-red-50 border border-red-200 rounded-lg p-3 flex items-start gap-2">
                <i className="ri-error-warning-line text-red-600 mt-0.5"></i>
                <p className="text-sm text-red-700">{error}</p>
              </div>
            ) : null}

            <button
              type="submit"
              disabled={isLoading}
              className="w-full bg-[#1E88E5] hover:bg-[#1565C0] disabled:opacity-50 text-white font-semibold py-2.5 rounded-lg flex items-center justify-center gap-2 cursor-pointer"
            >
              {isLoading ? (
                <>
                  <i className="ri-loader-4-line animate-spin"></i>
                  Signing in…
                </>
              ) : (
                <>
                  <i className="ri-login-circle-line"></i>
                  Sign in
                </>
              )}
            </button>
          </form>

          <div className="mt-5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-3">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 mb-2">
              Demo logins
            </p>
            <div className="space-y-1.5">
              {[
                { label: 'Requester', email: 'requester@procure.com', password: 'demo1234' },
                { label: 'L1 Manager', email: 'manager@procure.com', password: 'demo1234' },
                { label: 'L2 Manager', email: 'prmanager@procure.com', password: 'demo1234' },
                { label: 'CFO', email: 'cfo@procure.com', password: 'demo1234' },
                { label: 'SCM Buyer', email: 'scm@procure.com', password: 'demo1234' },
                { label: 'SCM Deepa', email: 'deepa.murthy@sipl.local', password: 'demo1234' },
                { label: 'SCM Manager', email: 'rajeev.v@sipl.local', password: 'demo1234' },
                { label: 'Accounts', email: 'accounts@procure.com', password: 'demo1234' },
                { label: 'Accounts Manager', email: 'accountsmanager@procure.com', password: 'demo1234' },
                { label: 'Vendor', email: 'vendor@procure.com', password: 'demo1234' },
                { label: 'Admin', email: 'admin@procure.com', password: 'demo1234' },
              ].map((demo) => (
                <button
                  key={demo.email}
                  type="button"
                  onClick={() => {
                    setEmail(demo.email);
                    setPassword(demo.password);
                    setError('');
                  }}
                  className="w-full flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-left text-xs hover:border-[#90CAF9] hover:bg-[#E3F2FD]/50 cursor-pointer"
                >
                  <span className="font-semibold text-slate-800">{demo.label}</span>
                  <span className="truncate text-slate-500">{demo.email}</span>
                </button>
              ))}
            </div>
            <p className="mt-2 text-[11px] text-slate-500">Password for all demos: demo1234</p>
          </div>

          <div className="mt-6 pt-5 border-t border-slate-100 text-center">
            <p className="text-xs text-slate-500">
              Other accounts?{' '}
              <Link to="/login" className="text-[#1565C0] font-medium hover:underline">
                Sign in
              </Link>
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
