import { useState, type FormEvent } from 'react';
import { useAuth } from '../lib/auth';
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
    <div className="grid h-full lg:grid-cols-[1fr_440px]">
      {/* A quiet nod to the product: a dimmed 3x3 wall of idle monitors. */}
      <div className="relative hidden overflow-hidden bg-black lg:block" aria-hidden>
        <div className="absolute inset-8 grid grid-cols-3 gap-[2px] opacity-60">
          {Array.from({ length: 9 }, (_, i) => (
            <div key={i} className="relative bg-[#0d1014]">
              <span className="osd absolute bottom-2 left-3 text-[11px] text-white/35 tabular">CH{i + 1}</span>
              <span className="absolute right-2 top-2 size-1.5 rounded-full bg-live/40" />
            </div>
          ))}
        </div>
      </div>
      <div className="flex items-center justify-center border-l border-line bg-panel px-8">
        <form onSubmit={submit} className="w-full max-w-sm space-y-5">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">UNOview</h1>
            <p className="mt-1 text-muted">Sign in to the monitoring workspace.</p>
          </div>
          <Field label="Username">
            <Input autoFocus autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required />
          </Field>
          <Field label="Password">
            <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </Field>
          <ErrorNote error={error} />
          <Button type="submit" variant="primary" busy={busy} className="w-full justify-center">
            Sign in
          </Button>
        </form>
      </div>
    </div>
  );
}
