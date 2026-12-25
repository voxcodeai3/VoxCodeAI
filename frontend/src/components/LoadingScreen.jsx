import React from 'react';
import { Loader2, RefreshCw } from 'lucide-react';

const DOTS = ['.', '..', '...'];

/**
 * Modern, professional loading screen.
 *
 * Props:
 *   variant  - 'cold-start' | 'maintenance' | 'session' | 'generic'
 *   title    - override the default heading
 *   message  - override the default sub-text
 *   onRetry  - optional callback shown as a "Retry" button (maintenance)
 */
export default function LoadingScreen({
  variant = 'cold-start',
  title,
  message,
  onRetry,
}) {
  const [dotIndex, setDotIndex] = React.useState(0);

  const defaults = {
    'cold-start': {
      title: 'Waking up VoxCode…',
      message: 'The server is starting after being idle. This usually takes a few seconds.',
      icon: <RefreshCw className="h-6 w-6" />,
    },
    'maintenance': {
      title: 'Temporarily offline',
      message: 'VoxCode is under maintenance. Please check back shortly.',
      icon: (
        <div className="h-8 w-8 rounded-full bg-amber-500/10 border border-amber-400/20 flex items-center justify-center">
          <span className="text-amber-400 text-xl">🛠</span>
        </div>
      ),
    },
    'session': {
      title: 'Initializing secure session…',
      message: 'Preparing your learning environment.',
      icon: <Loader2 className="h-6 w-6 animate-spin" />,
    },
    generic: {
      title: 'Loading…',
      message: 'Please wait.',
      icon: <Loader2 className="h-6 w-6 animate-spin" />,
    },
  };

  const cfg = defaults[variant];
  const heading = title || cfg.title;
  const body = message || cfg.message;

  React.useEffect(() => {
    const t = setInterval(() => setDotIndex((i) => (i + 1) % DOTS.length), 400);
    return () => clearInterval(t);
  }, []);

  const trailing = DOTS[dotIndex];

  return (
    <div className="relative min-h-screen overflow-hidden bg-[#020409]">
      {/* Background glow orbs */}
      <div className="fixed inset-0 -z-10 overflow-hidden pointer-events-none">
        <div className="absolute top-[-10%] left-[-10%] h-[40vw] w-[40vw] rounded-full bg-cyan-500/10 blur-[128px]" />
        <div className="absolute bottom-[-10%] right-[-10%] h-[40vw] w-[40vw] rounded-full bg-blue-600/8 blur-[128px]" />
        <div className="absolute top-[20%] right-[15%] h-[20vw] w-[20vw] rounded-full bg-purple-600/5 blur-[96px]" />
      </div>

      <div className="flex min-h-screen items-center justify-center p-6 sm:p-12">
        <div className="relative flex flex-col items-center gap-5 w-full max-w-md">
          {/* Brand mark */}
          <div className="relative h-20 w-20 flex items-center justify-center">
            <div className="absolute inset-0 rounded-2xl border border-cyan-400/20 bg-cyan-500/5 blur-xl" />
            <div className="relative z-10 flex h-12 w-12 items-center justify-center rounded-xl border border-cyan-400/30 bg-[#08090d]/80 backdrop-blur-md">
              {cfg.icon}
            </div>
          </div>

          {/* Glass card */}
          <div className="w-full flex flex-col items-center gap-4 px-6 py-8 rounded-3xl border border-white/10 bg-[#040a14]/60 backdrop-blur-xl shadow-2xl">
            <h2 className="text-xl font-semibold text-white tracking-tight sm:text-2xl">
              {heading}
            </h2>
            <p className="text-sm text-white/50 text-center leading-relaxed">
              {body}{trailing}
            </p>
            {onRetry && (
              <button
                onClick={onRetry}
                className="mt-4 inline-flex items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-4 py-2 text-sm text-white/90 hover:bg-white/10 hover:text-white transition-colors focus:outline-none focus:ring-2 focus:ring-cyan-500/30"
              >
                <RefreshCw className="h-4 w-4" /> Retry
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
