import { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { isLoggingOut } from '../../utils/refexOneUrl';

interface ProtectedRouteProps {
  children: ReactNode;
}

export default function ProtectedRoute({ children }: ProtectedRouteProps) {
  const { isAuthenticated, isLoading } = useAuth();
  const location = useLocation();

  if (isLoading) {
    return null;
  }

  if (!isAuthenticated) {
    if (isLoggingOut()) return null;
    const returnPath = `${location.pathname}${location.search || ''}`;
    const qs = returnPath && returnPath !== '/' ? `?redirect=${encodeURIComponent(returnPath)}` : '';
    return <Navigate to={`/login${qs}`} replace state={{ from: location }} />;
  }

  return <>{children}</>;
}
