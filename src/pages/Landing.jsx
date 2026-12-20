import { Link } from 'react-router-dom';

// The same six agents are listed in index.html (noscript + JSON-LD) and public/llms.txt: change all three.
const AGENTS = [
  { icon: '🔧', title: 'Website agent', desc: 'Describe a bug or a new feature in plain words. It makes the change in your own code, ready for you to review.' },
  { icon: '🎬', title: 'Video agent', desc: 'Turns a news story or a property listing into a short video with a voice-over and your logo.' },
  { icon: '🔎', title: 'SEO agent', desc: 'Reads your Google Search Console every week and tells you what moved and what to do next.' },
  { icon: '📞', title: 'Lead agent', desc: 'Gives you a short call brief before you phone an enquiry: what they want and how to open.' },
  { icon: '📣', title: 'Marketing agent', desc: 'Writes a weekly plan and draft posts from your own numbers. Nothing goes out until you approve it.' },
  { icon: '🌙', title: 'Daily report agent', desc: "Sends your team's day to you on WhatsApp every evening." },
];

const STEPS = [
  { n: '1', t: 'Tell us the repeated work', d: 'The job someone does by hand every day or every week.' },
  { n: '2', t: 'We set up the agent', d: 'Connected to your website and your data, with your voice and your logo.' },
  { n: '3', t: 'It works, you check', d: 'The agent does the job on time. You look at the result and decide.' },
];

export default function Landing() {
  return (
    <div className="page-bg min-h-screen">
      <header className="container-app flex items-center justify-between py-5">
        <span className="flex items-center gap-2.5 font-bold text-xl text-ink">
          <span className="logo-mark" aria-hidden>✦</span>
          Bosun
        </span>
        <Link
          to="/auth"
          className="btn btn-ghost btn-sm font-semibold text-brand-600 hover:text-brand-700"
        >
          Sign in
        </Link>
      </header>

      <main className="container-app max-w-4xl py-12 sm:py-28">
        <div className="animate-fade-up text-center">
          <span className="badge badge-brand mx-auto mb-6">
            <span aria-hidden>⚡</span>
            AI agents for small businesses in India
          </span>
        </div>

        <h1 className="animate-fade-up animate-fade-up-delay-1 mt-8 text-center text-5xl font-black tracking-tight text-ink sm:text-6xl sm:leading-[1.1]">
          AI agents for the work
          {' '}
          <span className="bg-gradient-to-r from-brand-600 via-brand-500 to-teal-600 bg-clip-text text-transparent">
            you repeat every day
          </span>
        </h1>
        <p className="animate-fade-up animate-fade-up-delay-2 mt-6 text-center text-xl leading-relaxed text-ink-soft sm:text-2xl">
          Website fixes, short videos, SEO reports, call briefs. Bosun’s agents do the daily work, and you check it.
        </p>

        <div className="animate-fade-up animate-fade-up-delay-3 mt-10 flex flex-col gap-3 sm:flex-row sm:justify-center">
          <Link to="/auth" className="btn btn-primary btn-lg">
            Get started
          </Link>
          <a href="#agents" className="btn btn-outline btn-lg">
            See the agents
          </a>
        </div>
        <p className="animate-fade-up animate-fade-up-delay-3 mt-4 text-center text-sm text-ink-muted">New accounts are set up by us, one business at a time.</p>

        {/* Agents */}
        <h2 id="agents" className="mt-24 mb-12 text-center text-3xl font-bold text-ink">Pick the agent you need</h2>
        <div className="grid gap-6 sm:grid-cols-2">
          {AGENTS.map((cap, i) => (
            <div
              key={cap.title}
              className={`animate-fade-up card-subtle p-6 transition-all hover:shadow-md ${
                i === 0 ? 'animate-fade-up-delay-1' :
                i === 1 ? 'animate-fade-up-delay-2' :
                i === 2 ? 'animate-fade-up-delay-3' : ''
              }`}
            >
              <div className="text-3xl mb-3" aria-hidden>{cap.icon}</div>
              <h3 className="text-lg font-bold text-ink">{cap.title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-ink-soft">{cap.desc}</p>
            </div>
          ))}
        </div>

        {/* How it works */}
        <div className="mt-24">
          <h2 className="text-center text-3xl font-bold text-ink mb-12">How it works</h2>
          <div className="grid gap-6 sm:grid-cols-3">
            {STEPS.map((s, i) => (
              <div
                key={s.n}
                className={`step-card animate-fade-up ${i === 0 ? 'animate-fade-up-delay-1' : i === 1 ? 'animate-fade-up-delay-2' : 'animate-fade-up-delay-3'}`}
              >
                <div className="step-num">{s.n}</div>
                <h3 className="mt-4 font-semibold text-ink">{s.t}</h3>
                <p className="mt-2 text-sm leading-relaxed text-ink-soft">{s.d}</p>
              </div>
            ))}
          </div>
        </div>

        {/* Trust signals */}
        <div className="mt-24 rounded-2xl border border-line bg-gradient-to-br from-brand-50 to-white p-8 text-center">
          <p className="text-sm font-semibold uppercase tracking-widest text-brand-600">Simple pricing</p>
          <p className="mt-4 text-lg text-ink-soft">Pay as you go from one wallet. A website fix that fails is never charged.</p>
        </div>
      </main>

      <footer className="container-app border-t border-line py-8 text-center text-sm text-ink-muted mt-12">
        <p>Made for India • Powered by Claude AI</p>
      </footer>
    </div>
  );
}
