import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

// Runs the real scripts/edge/update.sh against a real git remote, with stub npm / systemctl / setup.

const REPO = path.resolve(__dirname, '../../..');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();

let dir: string;
let remote: string;
let box: string;
let work: string;
let stubs: string;

function commit(cwd: string, files: Record<string, string>, msg: string): string {
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true });
    writeFileSync(path.join(cwd, f), c);
  }
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}

function stub(name: string, body: string) {
  const p = path.join(stubs, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p, 0o755);
}

function runUpdate(env: Record<string, string> = {}) {
  const r = spawnSync('bash', [path.join(box, 'scripts/edge/update.sh')], {
    cwd: box,
    encoding: 'utf8',
    env: { PATH: `${stubs}:${process.env.PATH}`, HOME: dir, EDGE_UPDATE_SUDO: '', EDGE_UPDATE_HEALTH_SECONDS: '2', EDGE_UPDATE_POLL_SECONDS: '1', EDGE_UPDATE_SETTLE_SECONDS: '0', ...env },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const calls = () => (existsSync(path.join(dir, 'calls.log')) ? readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split('\n') : []);

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'update-'));
  remote = path.join(dir, 'remote.git');
  work = path.join(dir, 'work');
  box = path.join(dir, 'box');
  stubs = path.join(dir, 'stubs');
  mkdirSync(stubs);
  git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  git(dir, 'clone', '-q', remote, work);
  git(work, 'checkout', '-q', '-b', 'main');
  mkdirSync(path.join(work, 'scripts/edge'), { recursive: true });
  copyFileSync(path.join(REPO, 'scripts/edge/update.sh'), path.join(work, 'scripts/edge/update.sh'));
  commit(work, { 'scripts/edge/setup-unix.sh': '#!/usr/bin/env bash\nexit 0\n', 'package-lock.json': '{}', VERSION: 'one' }, 'v1');
  chmodSync(path.join(work, 'scripts/edge/setup-unix.sh'), 0o755);
  chmodSync(path.join(work, 'scripts/edge/update.sh'), 0o755);
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '--amend', '--no-edit');
  git(work, 'push', '-q', 'origin', 'main');
  git(dir, 'clone', '-q', '-b', 'main', remote, box);

  // npm fails when the checked-out VERSION says "broken-build"; every call is recorded.
  stub('npm', `echo "npm $*" >> "${dir}/calls.log"; grep -q broken-build "${box}/VERSION" && exit 1; exit 0`);
  // systemctl: restart is recorded; the pid changes on each restart, and keeps changing when VERSION says "crash".
  stub(
    'systemctl',
    `
state="${dir}/pid"; [ -f "$state" ] || echo 100 > "$state"
case "$1" in
  restart) echo "restart $2" >> "${dir}/calls.log"; echo $(( $(cat "$state") + 1000 )) > "$state" ;;
  is-active) exit 0 ;;
  show) if grep -q crash "${box}/VERSION"; then echo $(( $(cat "$state") + 1 )) > "$state"; fi; cat "$state" ;;
esac`,
  );
});

describe('update.sh', () => {
  it('does nothing when already up to date', () => {
    const r = runUpdate();
    expect(r.code).toBe(0);
    expect(calls()).toEqual([]);
  });

  it('fast-forwards, rebuilds, restarts both services and reports healthy', () => {
    const sha = commit(work, { VERSION: 'two' }, 'v2');
    git(work, 'push', '-q', 'origin', 'main');
    const r = runUpdate();
    expect(r.code).toBe(0);
    expect(r.out).toContain('healthy');
    expect(git(box, 'rev-parse', 'HEAD')).toBe(sha);
    expect(calls()).toContain('restart unoview-mediamtx');
    expect(calls()).toContain('restart unoview-edge');
    expect(calls().some((c) => c.startsWith('npm ci'))).toBe(false); // lockfile unchanged
    expect(calls().filter((c) => c.startsWith('npm run build'))).toHaveLength(2);
  });

  it('reinstalls dependencies only when the lockfile changed', () => {
    commit(work, { 'package-lock.json': '{"changed":true}' }, 'deps');
    git(work, 'push', '-q', 'origin', 'main');
    expect(runUpdate().code).toBe(0);
    expect(calls().some((c) => c.startsWith('npm ci'))).toBe(true);
  });

  it('rolls back when the new version does not build, and does not retry it', () => {
    const good = git(box, 'rev-parse', 'HEAD');
    const bad = commit(work, { VERSION: 'broken-build' }, 'bad');
    git(work, 'push', '-q', 'origin', 'main');
    const first = runUpdate();
    expect(first.code).toBe(1);
    expect(first.out).toContain('rolling back');
    expect(git(box, 'rev-parse', 'HEAD')).toBe(good);
    expect(readFileSync(path.join(box, '.edge/bad-commit'), 'utf8').trim()).toBe(bad);
    const n = calls().length;
    const second = runUpdate();
    expect(second.code).toBe(0);
    expect(second.out).toContain('skipping');
    expect(calls().length).toBe(n);
    // A newer commit is tried again.
    const fixed = commit(work, { VERSION: 'three' }, 'fixed');
    git(work, 'push', '-q', 'origin', 'main');
    expect(runUpdate().code).toBe(0);
    expect(git(box, 'rev-parse', 'HEAD')).toBe(fixed);
    expect(existsSync(path.join(box, '.edge/bad-commit'))).toBe(false);
  });

  it('rolls back when the new version starts but keeps crashing', () => {
    const good = git(box, 'rev-parse', 'HEAD');
    commit(work, { VERSION: 'crash' }, 'crashy');
    git(work, 'push', '-q', 'origin', 'main');
    const r = runUpdate();
    expect(r.code).toBe(1);
    expect(r.out).toContain('did not stay up');
    expect(git(box, 'rev-parse', 'HEAD')).toBe(good);
  });

  it('refuses a rewritten history instead of resetting to it', () => {
    const before = git(box, 'rev-parse', 'HEAD');
    // Rewrite the commit the box already has (amend gives it a new hash), then force-push.
    writeFileSync(path.join(work, 'VERSION'), 'rewritten');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '--amend', '-m', 'rewritten history');
    git(work, 'push', '-q', '--force', 'origin', 'main');
    const r = runUpdate();
    expect(r.code).toBe(1);
    expect(r.out).toContain('not a fast-forward');
    expect(git(box, 'rev-parse', 'HEAD')).toBe(before);
    expect(calls()).toEqual([]);
  });

  it('can require signed commits', () => {
    commit(work, { VERSION: 'two' }, 'unsigned');
    git(work, 'push', '-q', 'origin', 'main');
    const r = runUpdate({ EDGE_UPDATE_REQUIRE_SIGNED: '1' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('not signed');
    expect(calls()).toEqual([]);
  });

  it('survives an unreachable remote', () => {
    git(box, 'remote', 'set-url', 'origin', path.join(dir, 'nowhere.git'));
    const r = runUpdate();
    expect(r.code).toBe(0);
    expect(r.out).toContain('cannot reach');
  });
});
