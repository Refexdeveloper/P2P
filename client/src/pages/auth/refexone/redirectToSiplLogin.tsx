import { Navigate, useLocation } from 'react-router-dom';

/** Old company SSO paths open the SIPL company login. */
export default function RedirectToSiplLogin() {
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const redirect = params.get('redirect') || params.get('returnUrl') || '';
  const qs = redirect ? `?redirect=${encodeURIComponent(redirect)}` : '';
  return <Navigate to={`/login${qs}`} replace />;
}
