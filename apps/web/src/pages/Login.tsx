import { useState, type FormEvent } from 'react';
import { useAuth } from '../lib/auth';
import { Logo } from '../components/icons';
import { Button, ErrorNote, Field, Input } from '../components/ui';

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
    <div className="grid min-h-full lg:grid-cols-[1fr_480px]">
      {/* A quiet nod to the product: a dimmed wall of idle monitors. Decorative only. */}
      <div className="relative hidden overflow-hidden bg-black lg:block" aria-hidden>
        <div className="absolute inset-x-10 bottom-44 top-10 grid grid-cols-3 grid-rows-3 gap-[3px]">
          {Array.from({ length: 9 }, (_, i) => (
            <div key={i} className="relative overflow-hidden bg-[#0a0c0f]">
              <span className="osd absolute bottom-2.5 left-3 text-xs font-medium text-white/40 tabular">CH {String(i + 1).padStart(2, '0')}</span>
              <span className="absolute right-3 top-3 size-1.5 rounded-full bg-live/50" />
            </div>
          ))}
        </div>
        <div className="absolute inset-x-10 bottom-10">
          <p className="max-w-md text-2xl font-semibold leading-snug tracking-tight text-ink">Every camera, one place. Live now, or any moment you missed.</p>
        </div>
      </div>
      <div className="flex items-center justify-center bg-panel px-5 py-10 lg:border-l lg:border-line lg:px-12">
        <form onSubmit={submit} className="w-full max-w-sm space-y-5">
          <div className="mb-8">
            <Logo className="mb-6 size-12" />
            <h1 className="text-3xl font-semibold tracking-tight">Sign in</h1>
            <p className="mt-1.5 text-muted">Welcome back to UNOview.</p>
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
      </div>
    </div>
  );
}
