import { Link } from 'react-router-dom';
import { BUSINESS as B } from './business.js';

export const LEGAL_LINKS = [
  { to: '/terms', label: 'Terms' },
  { to: '/privacy', label: 'Privacy' },
  { to: '/refund', label: 'Refunds' },
  { to: '/pricing', label: 'Pricing' },
  { to: '/contact', label: 'Contact' },
];

export function LegalFooterLinks({ className = '' }) {
  return (
    <nav aria-label="Policies" className={`flex flex-wrap justify-center gap-x-4 gap-y-1 ${className}`}>
      {LEGAL_LINKS.map((l) => (
        <Link key={l.to} to={l.to} className="hover:text-ink underline-offset-2 hover:underline">{l.label}</Link>
      ))}
    </nav>
  );
}

export function Operator() {
  return (
    <p>
      Bosun is a service operated by <strong>{B.legalName}</strong> (proprietor: {B.proprietor}),
      GSTIN {B.gstin}, {B.address}.{B.phone ? <> Phone: {B.phone}.</> : null}
    </p>
  );
}

export function EmailLink() {
  return (
    <>
      <a className="text-brand-600 underline" href={`mailto:${B.email}`}>{B.email}</a>
      {B.emailIsPlaceholder && <span className="text-bad"> (placeholder: real address to be set)</span>}
    </>
  );
}

export default function LegalLayout({ title, children }) {
  return (
    <div className="page-bg min-h-screen">
      <header className="container-app flex items-center justify-between py-5">
        <Link to="/" className="flex items-center gap-2.5 font-bold text-xl text-ink">
          <span className="logo-mark" aria-hidden>✦</span>
          Bosun
        </Link>
        <Link to="/auth" className="btn btn-ghost btn-sm font-semibold text-brand-600">Sign in</Link>
      </header>
      <main className="container-app max-w-3xl pb-8">
        <h1 className="text-3xl font-black tracking-tight text-ink">{title}</h1>
        <p className="mt-1 text-sm text-ink-muted">Last updated: {B.lastUpdated}</p>
        <div className="mt-6 space-y-4 text-ink-soft leading-relaxed [&_h2]:mt-8 [&_h2]:text-lg [&_h2]:font-bold [&_h2]:text-ink [&_ul]:list-disc [&_ul]:pl-6 [&_ul]:space-y-1">
          {children}
        </div>
      </main>
      <footer className="container-app border-t border-line py-8 text-center text-sm text-ink-muted mt-12">
        <LegalFooterLinks />
        <p className="mt-3">{B.legalName} · GSTIN {B.gstin}</p>
      </footer>
    </div>
  );
}
