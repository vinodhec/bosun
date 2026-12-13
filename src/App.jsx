import { Routes, Route, Navigate } from 'react-router-dom';
import { useAuth } from './hooks/useAuth.js';
import Landing from './pages/Landing.jsx';
import Auth from './pages/Auth.jsx';
import Dashboard from './pages/Dashboard.jsx';
import Admin from './pages/Admin.jsx';
import SharedItem from './pages/SharedItem.jsx';
import Terms from './legal/Terms.jsx';
import Privacy from './legal/Privacy.jsx';
import Refund from './legal/Refund.jsx';
import Contact from './legal/Contact.jsx';
import Pricing from './legal/Pricing.jsx';

function RequireAuth({ children }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="page-bg flex min-h-screen flex-col items-center justify-center gap-3 text-ink-soft">
        <div className="spinner" aria-hidden />
        <span className="text-sm font-medium">Loading…</span>
      </div>
    );
  }
  if (!user) return <Navigate to="/auth" replace />;
  return children;
}

export default function App() {
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/auth" element={<Auth />} />
      <Route path="/dashboard" element={<RequireAuth><Dashboard /></RequireAuth>} />
      <Route path="/admin" element={<RequireAuth><Admin /></RequireAuth>} />
      <Route path="/shared/:type/:id" element={<RequireAuth><SharedItem /></RequireAuth>} />
      <Route path="/terms" element={<Terms />} />
      <Route path="/privacy" element={<Privacy />} />
      <Route path="/refund" element={<Refund />} />
      <Route path="/contact" element={<Contact />} />
      <Route path="/pricing" element={<Pricing />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
