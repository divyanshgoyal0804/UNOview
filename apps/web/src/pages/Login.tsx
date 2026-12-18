import { useState, type FormEvent } from 'react';
import { useAuth } from '../lib/auth';
import { Logo } from '../components/icons';
import { Button, ErrorNote, Field, GlassCard, Input } from '../components/ui';

export function LoginPage() {
  const { login } = useAuth();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(username, password);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative flex min-h-full items-center justify-center overflow-hidden bg-canvas px-4 py-10">
      {/* Calm drifting colour behind the card. Decorative; stilled for reduced motion. */}
      <style>{`
        @keyframes uv-drift-a { to { transform: translate3d(8vw, 6vh, 0) scale(1.15); } }
        @keyframes uv-drift-b { to { transform: translate3d(-9vw, -5vh, 0) scale(1.1); } }
        .uv-orb-a { animation: uv-drift-a 22s ease-in-out infinite alternate; }
        .uv-orb-b { animation: uv-drift-b 28s ease-in-out infinite alternate; }
        @media (prefers-reduced-motion: reduce) { .uv-orb-a, .uv-orb-b { animation: none; } }
      `}</style>
      <div className="pointer-events-none absolute inset-0" aria-hidden>
        <div className="uv-orb-a absolute -left-[10%] -top-[20%] size-[50rem] max-w-[120vw] rounded-full bg-accent/20 blur-[110px]" />
        <div className="uv-orb-b absolute -bottom-[25%] -right-[10%] size-[46rem] max-w-[120vw] rounded-full bg-[#6b5bff]/20 blur-[120px]" />
        <div
          className="absolute inset-0 opacity-[0.35]"
          style={{
            backgroundImage: 'linear-gradient(rgb(255 255 255 / 0.04) 1px, transparent 1px), linear-gradient(90deg, rgb(255 255 255 / 0.04) 1px, transparent 1px)',
            backgroundSize: '56px 56px',
            maskImage: 'radial-gradient(ellipse at center, black 20%, transparent 70%)',
            WebkitMaskImage: 'radial-gradient(ellipse at center, black 20%, transparent 70%)',
          }}
        />
      </div>

      <main className="relative w-full max-w-sm">
        <GlassCard strong className="rounded-2xl p-6 sm:p-8">
          <form onSubmit={submit} className="space-y-5">
            <div className="mb-2">
              <span className="mb-5 inline-flex size-14 items-center justify-center rounded-2xl bg-white/[0.05] shadow-[inset_0_0_0_1px_rgb(255_255_255/0.1),0_0_40px_-8px_var(--color-glow)]">
                <Logo className="size-9" />
              </span>
              <h1 className="text-[1.75rem] leading-[1.1] font-semibold tracking-[-0.035em]">Sign in to UNOview</h1>
              <p className="mt-1.5 text-[15px] text-muted">Every camera, one place. Live now, or any moment you missed.</p>
            </div>
            <Field label="Username">
              <Input autoFocus autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} required />
            </Field>
            <Field label="Password">
              <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
            </Field>
            <ErrorNote error={error} />
            <Button type="submit" variant="primary" busy={busy} className="w-full">
              Sign in
            </Button>
          </form>
        </GlassCard>
      </main>
    </div>
  );
}
