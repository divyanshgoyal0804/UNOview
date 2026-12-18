import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { GeometryEditor } from '../components/GeometryEditor';
import { Icon } from '../components/icons';
import { BUTTON_BASE, Button, Chip, Empty, ErrorNote, Field, Input, linkCls, Loading, PageHeader, Panel, Section, Segmented, Select, SeverityLabel, Skeleton, Switch, Tag, useData } from '../components/ui';
import { ANALYTICS_KINDS, DEVICE_KINDS, EVENT_KIND_LABEL, WEEKDAYS } from '../lib/alertMeta';
import { api, type AlertRule, type Camera, type EventKind, type Geometry, type RuleInput, type Schedule, type Severity } from '../lib/api';

function describeSchedule(s: Schedule): string {
  if (!s.windows.length) return 'Always';
  const names = new Map(WEEKDAYS.map((d) => [d.value, d.label]));
  const dayText = (days: number[]) => {
    const set = [...days].sort().join();
    if (days.length === 7) return 'Every day';
    if (set === '1,2,3,4,5') return 'Weekdays';
    if (set === '0,6') return 'Weekends';
    return WEEKDAYS.filter((d) => days.includes(d.value)).map((d) => names.get(d.value)).join(', ');
  };
  return s.windows.map((w) => `${dayText(w.days)} ${w.start === w.end ? 'all day' : `${w.start}–${w.end}`}`).join('; ');
}

function describeRule(r: AlertRule, cameras: Camera[]): string {
  const kinds = r.eventKinds.map((k) => EVENT_KIND_LABEL[k]).join(', ');
  const where = r.cameraIds === null ? 'All cameras' : r.cameraIds.length === 1 ? (cameras.find((c) => c.id === r.cameraIds![0])?.name ?? '1 camera') : `${r.cameraIds.length} cameras`;
  return [r.source === 'analytics' ? 'Analytics' : 'Recorder', kinds, where, describeSchedule(r.schedule)].join(' · ');
}

export function RulesPage() {
  const sites = useData(() => api.sites(), []);
  const cams = useData(() => api.cameras(), []);
  if (sites.loading) return <Loading label="Loading rules" />;
  if (sites.error) return <div className="p-4 sm:p-8"><ErrorNote error={sites.error} /></div>;
  const list = sites.data?.sites ?? [];
  return (
    <div>
      <PageHeader title="Alert rules" description="Decide which events raise an alert, on which cameras, when, and how loudly." />
      <div className="space-y-10 px-4 pb-8 sm:px-8">
        {!list.length && <Empty icon="rules" title="No sites yet">Add a device first. Each site starts with rules for tampering, lost video and storage problems.</Empty>}
        {list.map((s) => (
          <SiteRules key={s.id} siteId={s.id} siteName={s.name} showName={list.length > 1} cameras={(cams.data?.cameras ?? []).filter((c) => c.siteId === s.id)} />
        ))}
      </div>
    </div>
  );
}

function SiteRules({ siteId, siteName, showName, cameras }: { siteId: string; siteName: string; showName: boolean; cameras: Camera[] }) {
  const { data, error, loading, reload, setData } = useData(() => api.rules(siteId), [siteId]);
  const [actionError, setActionError] = useState<unknown>(null);
  const rules = data?.rules ?? [];

  const toggle = async (r: AlertRule, enabled: boolean) => {
    setActionError(null);
    setData({ rules: rules.map((x) => (x.id === r.id ? { ...x, enabled } : x)) });
    try {
      await api.updateRule(siteId, r.id, { enabled });
    } catch (e) {
      setActionError(e);
      reload();
    }
  };

  const newRule = (
    <Link to={`/rules/${siteId}/new`} className={`${BUTTON_BASE} bg-accent font-semibold text-accent-ink shadow-[inset_0_1px_0_rgb(255_255_255/0.4)] hover:bg-accent-strong hover:shadow-[0_0_26px_-4px_var(--color-glow)]`}>
      <Icon name="plus" className="size-4" />
      New rule
    </Link>
  );
  const active = rules.filter((r) => r.enabled).length;

  return (
    <section aria-label={showName ? `Rules for ${siteName}` : 'Rules'} className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">{showName ? siteName : 'Rules'}</h2>
          {!loading && rules.length > 0 && <p className="mt-0.5 text-sm text-muted tabular">{active} of {rules.length} on</p>}
        </div>
        {newRule}
      </div>
      <ErrorNote error={error ?? actionError} />
      {loading ? (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-32 rounded-xl" />
          ))}
        </div>
      ) : !rules.length ? (
        <Empty icon="rules" title="No rules for this site" action={newRule}>Create a rule to be alerted about something specific.</Empty>
      ) : (
        <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {rules.map((r) => (
            <li key={r.id} className={`surface lift flex flex-col rounded-xl ${r.enabled ? '' : 'opacity-70'}`}>
              <div className="flex items-start gap-2 p-4 pb-2">
                <Link to={`/rules/${siteId}/${r.id}`} className="min-w-0 flex-1 rounded-sm">
                  <span className="block truncate font-medium hover:text-accent-strong">{r.name}</span>
                  <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                    <SeverityLabel severity={r.severity} className="text-xs text-muted" />
                    {!r.notify && <Tag>No push</Tag>}
                  </span>
                </Link>
                <span className="flex items-center gap-1">
                  <span className="text-xs text-muted" aria-hidden>{r.enabled ? 'On' : 'Off'}</span>
                  <Switch checked={r.enabled} onChange={(v) => void toggle(r, v)} label={`${r.name} enabled`} />
                </span>
              </div>
              <Link to={`/rules/${siteId}/${r.id}`} className="mt-auto flex items-end gap-2 rounded-b-xl px-4 pb-4 pt-1" tabIndex={-1} aria-hidden>
                <span className="line-clamp-3 flex-1 text-sm text-muted">{describeRule(r, cameras)}</span>
                <Icon name="chevronRight" className="size-4 shrink-0 text-faint" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const COOLDOWNS = [
  { value: 0, label: 'Every time' },
  { value: 30, label: '30 seconds' },
  { value: 60, label: '1 minute' },
  { value: 120, label: '2 minutes' },
  { value: 300, label: '5 minutes' },
  { value: 900, label: '15 minutes' },
  { value: 3600, label: '1 hour' },
];

const BLANK: RuleInput = {
  name: '',
  enabled: true,
  source: 'device',
  cameraIds: null,
  eventKinds: ['person'],
  objectTypes: [],
  geometry: null,
  minDwellSec: 0,
  schedule: { windows: [] },
  severity: 'warning',
  cooldownSec: 120,
  notify: true,
};

export function RuleEditorPage() {
  const { siteId = '', ruleId = '' } = useParams();
  const isNew = ruleId === 'new';
  const rule = useData(() => (isNew ? Promise.resolve(null) : api.rule(siteId, ruleId)), [siteId, ruleId]);
  const cams = useData(() => api.cameras(), []);
  const sites = useData(() => api.sites(), []);
  if (rule.loading || cams.loading) return <Loading label="Loading rule" />;
  if (rule.error || cams.error) return <div className="p-4 sm:p-8"><ErrorNote error={rule.error ?? cams.error} /></div>;
  const initial: RuleInput = rule.data ? (({ id: _id, siteId: _s, ...rest }) => rest)(rule.data.rule) : BLANK;
  return <RuleForm key={ruleId} siteId={siteId} siteName={sites.data?.sites.find((s) => s.id === siteId)?.name} ruleId={isNew ? null : ruleId} initial={initial} cameras={(cams.data?.cameras ?? []).filter((c) => c.siteId === siteId)} />;
}

function RuleForm({ siteId, siteName, ruleId, initial, cameras }: { siteId: string; siteName: string | undefined; ruleId: string | null; initial: RuleInput; cameras: Camera[] }) {
  const navigate = useNavigate();
  const [r, setR] = useState<RuleInput>(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [frameCamera, setFrameCamera] = useState<string>(() => initial.cameraIds?.[0] ?? '');
  const set = (p: Partial<RuleInput>) => setR((cur) => ({ ...cur, ...p }));
  const analytics = r.source === 'analytics';
  const kinds = analytics ? ANALYTICS_KINDS : DEVICE_KINDS;
  const zones = useMemo(() => {
    try {
      return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
    } catch {
      return [];
    }
  }, []);

  // The drawing frame must come from a camera the rule applies to.
  const frameChoices = r.cameraIds === null ? cameras : cameras.filter((c) => r.cameraIds!.includes(c.id));
  useEffect(() => {
    if (!frameChoices.some((c) => c.id === frameCamera)) setFrameCamera(frameChoices[0]?.id ?? '');
  }, [frameChoices, frameCamera]);

  const switchSource = (source: 'device' | 'analytics') => {
    if (source === r.source) return;
    set({
      source,
      eventKinds: (source === 'analytics' ? ANALYTICS_KINDS : DEVICE_KINDS).includes(r.eventKinds[0]!) ? r.eventKinds.filter((k) => (source === 'analytics' ? ANALYTICS_KINDS : DEVICE_KINDS).includes(k)) : ['person'],
      objectTypes: source === 'analytics' ? ['Human'] : [],
      geometry: null,
      minDwellSec: 0,
    });
  };
  const toggleKind = (k: EventKind) => set({ eventKinds: r.eventKinds.includes(k) ? r.eventKinds.filter((x) => x !== k) : [...r.eventKinds, k] });
  const toggleCamera = (id: string) => {
    const cur = r.cameraIds ?? [];
    set({ cameraIds: cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id] });
  };
  const setWindow = (i: number, patch: Partial<Schedule['windows'][number]>) => set({ schedule: { ...r.schedule, windows: r.schedule.windows.map((w, j) => (j === i ? { ...w, ...patch } : w)) } });

  const validate = (): string[] => {
    const p: string[] = [];
    if (!r.name.trim()) p.push('Give the rule a name.');
    if (!r.eventKinds.length) p.push('Choose at least one thing to detect.');
    if (r.cameraIds !== null && !r.cameraIds.length) p.push('Choose at least one camera, or switch to all cameras.');
    if (r.schedule.windows.some((w) => !w.days.length)) p.push('Each time window needs at least one day.');
    return p;
  };

  const save = async () => {
    const p = validate();
    setProblems(p);
    if (p.length) return;
    setSaving(true);
    setError(null);
    try {
      const body: RuleInput = { ...r, name: r.name.trim() };
      if (ruleId) await api.updateRule(siteId, ruleId, body);
      else await api.createRule(siteId, body);
      navigate('/rules');
    } catch (e) {
      setError(e);
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!ruleId || !window.confirm(`Delete the rule “${r.name}”? Alerts it already raised are kept.`)) return;
    try {
      await api.deleteRule(siteId, ruleId);
      navigate('/rules');
    } catch (e) {
      setError(e);
    }
  };

  const scheduled = r.schedule.windows.length > 0;
  const cooldownOptions = COOLDOWNS.some((c) => c.value === r.cooldownSec) ? COOLDOWNS : [...COOLDOWNS, { value: r.cooldownSec, label: `${r.cooldownSec} seconds` }].sort((a, b) => a.value - b.value);

  return (
    <div className="pb-4">
      <div className="px-4 pt-4 sm:px-8 sm:pt-6">
        <Link to="/rules" className={`${linkCls} gap-1.5`}>
          <Icon name="arrowLeft" className="size-4" />
          All rules
        </Link>
      </div>
      <PageHeader title={ruleId ? 'Edit rule' : 'New rule'} description={siteName} />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        className="px-4 sm:px-8"
        noValidate
      >
        <div className="space-y-10">
        <Section layout="split" title="Basics" description="Name the rule, choose where events come from and how serious they are.">
        <Panel>
          <div className="space-y-5">
            <Field label="Name">
              <Input value={r.name} onChange={(e) => set({ name: e.target.value })} placeholder="Person at the back door after hours" maxLength={128} autoFocus={!ruleId} />
            </Field>
            <div>
              <div className="mb-1.5 text-sm font-medium text-muted">Detected by</div>
              <Segmented<'device' | 'analytics'>
                label="Source"
                value={r.source}
                onChange={switchSource}
                options={[
                  { value: 'device', label: 'Recorder events' },
                  { value: 'analytics', label: 'Analytics on site' },
                ]}
                className="w-full sm:w-auto"
              />
              <p className="mt-1.5 text-xs text-faint">
                {analytics ? 'The on-site analytics watch the picture for people and vehicles in an area you draw.' : 'The recorder or camera reports the event itself: motion, tampering, lost video, storage errors.'}
              </p>
            </div>
            <div>
              <div className="mb-1.5 text-sm font-medium text-muted">Severity</div>
              <Segmented<Severity>
                label="Severity"
                value={r.severity}
                onChange={(severity) => set({ severity })}
                options={[
                  { value: 'info', label: 'Info' },
                  { value: 'warning', label: 'Warning' },
                  { value: 'critical', label: 'Critical' },
                ]}
                className="w-full sm:w-auto"
              />
            </div>
            <div className="flex items-center gap-3">
              <div className="mr-auto">
                <div className="font-medium">Send a push notification</div>
                <div className="text-sm text-muted">The alert is always listed. Critical alerts ignore quiet hours.</div>
              </div>
              <Switch checked={r.notify} onChange={(notify) => set({ notify })} label="Send a push notification" />
            </div>
            <div className="flex items-center gap-3">
              <div className="mr-auto">
                <div className="font-medium">Rule is on</div>
                <div className="text-sm text-muted">Switch off to keep the rule without alerting.</div>
              </div>
              <Switch checked={r.enabled} onChange={(enabled) => set({ enabled })} label="Rule is on" />
            </div>
          </div>
        </Panel>

        </Section>

        <Section layout="split" title="What to detect" description="Pick the events that raise an alert.">
        <Panel>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Events">
            {kinds.map((k) => (
              <Chip key={k} selected={r.eventKinds.includes(k)} onClick={() => toggleKind(k)}>
                {EVENT_KIND_LABEL[k]}
              </Chip>
            ))}
          </div>
          {analytics && (
            <div className="mt-5">
              <div className="mb-1.5 text-sm font-medium text-muted">Object types</div>
              <div className="flex flex-wrap gap-2" role="group" aria-label="Object types">
                {[
                  ['Human', 'People'],
                  ['Vehicle', 'Vehicles'],
                ].map(([v, label]) => (
                  <Chip key={v} selected={r.objectTypes.includes(v!)} onClick={() => set({ objectTypes: r.objectTypes.includes(v!) ? r.objectTypes.filter((x) => x !== v) : [...r.objectTypes, v!] })}>
                    {label}
                  </Chip>
                ))}
              </div>
              <p className="mt-1.5 text-xs text-faint">Leave both unselected to include any object.</p>
            </div>
          )}
        </Panel>

        </Section>

        <Section layout="split" title="Cameras" description="Which cameras this rule covers.">
        <Panel>
          <Segmented<'all' | 'some'>
            label="Cameras"
            value={r.cameraIds === null ? 'all' : 'some'}
            onChange={(v) => set({ cameraIds: v === 'all' ? null : cameras.slice(0, 1).map((c) => c.id) })}
            options={[
              { value: 'all', label: 'All cameras' },
              { value: 'some', label: 'Choose cameras' },
            ]}
            className="w-full sm:w-auto"
          />
          {r.cameraIds !== null && (
            <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label="Choose cameras">
              {cameras.map((c) => (
                <Chip key={c.id} selected={r.cameraIds!.includes(c.id)} onClick={() => toggleCamera(c.id)}>
                  {c.name}
                </Chip>
              ))}
              {!cameras.length && <p className="text-sm text-muted">This site has no cameras yet.</p>}
            </div>
          )}
        </Panel>

        </Section>

        {analytics && (
          <Section layout="split" title="Where in the picture" description="Draw the area or line to watch.">
          <Panel>
            <p className="mb-4 text-sm text-muted">Draw the area or line to watch. Without a drawing the rule looks at the whole picture. The same drawing applies to every camera this rule covers.</p>
            {frameChoices.length > 1 && (
              <div className="mb-4 max-w-xs">
                <Field label="Draw on the picture from">
                  <Select value={frameCamera} onChange={(e) => setFrameCamera(e.target.value)}>
                    {frameChoices.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
            )}
            <GeometryEditor cameraId={frameCamera || null} value={r.geometry} onChange={(geometry: Geometry | null) => set({ geometry })} />
            <div className="mt-5 max-w-xs">
              <Field label="Stay at least (seconds)" hint={r.eventKinds.includes('loitering') ? 'Only alert when an object remains in the area this long. Loitering needs at least 30 seconds, whatever you enter here.' : 'Only alert when an object remains in the area this long. 0 alerts immediately.'}>
                <Input type="number" inputMode="numeric" min={0} max={86400} value={r.minDwellSec} onChange={(e) => set({ minDwellSec: Math.max(0, Math.min(86400, Math.round(Number(e.target.value) || 0))) })} />
              </Field>
            </div>
          </Panel>
          </Section>
        )}

        <Section layout="split" title="When" description="Limit the rule to certain days and hours.">
        <Panel>
          <Segmented<'always' | 'set'>
            label="Schedule"
            value={scheduled ? 'set' : 'always'}
            onChange={(v) => set({ schedule: v === 'always' ? { ...(r.schedule.timezone && { timezone: r.schedule.timezone }), windows: [] } : { ...r.schedule, windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '22:00', end: '06:00' }] } })}
            options={[
              { value: 'always', label: 'Always' },
              { value: 'set', label: 'Only at set times' },
            ]}
            className="w-full sm:w-auto"
          />
          {scheduled && (
            <div className="mt-4 space-y-4">
              {r.schedule.windows.map((w, i) => (
                <fieldset key={i} className="rounded-lg border border-line bg-black/25 p-3">
                  <legend className="px-1 text-xs text-muted">Time window {i + 1}</legend>
                  <div className="flex flex-wrap gap-2" role="group" aria-label="Days">
                    {WEEKDAYS.map((d) => (
                      <Chip key={d.value} selected={w.days.includes(d.value)} onClick={() => setWindow(i, { days: w.days.includes(d.value) ? w.days.filter((x) => x !== d.value) : [...w.days, d.value].sort() })}>
                        {d.label}
                      </Chip>
                    ))}
                  </div>
                  <div className="mt-3 grid grid-cols-[1fr_1fr_auto] items-end gap-3">
                    <Field label="From">
                      <Input type="time" value={w.start} onChange={(e) => e.target.value && setWindow(i, { start: e.target.value })} />
                    </Field>
                    <Field label="Until">
                      <Input type="time" value={w.end} onChange={(e) => e.target.value && setWindow(i, { end: e.target.value })} />
                    </Field>
                    <Button variant="ghost" onClick={() => set({ schedule: { ...r.schedule, windows: r.schedule.windows.filter((_, j) => j !== i) } })} aria-label={`Remove time window ${i + 1}`}>
                      <Icon name="trash" className="size-4" />
                    </Button>
                  </div>
                  <p className="mt-2 text-xs text-faint">
                    {w.start === w.end ? 'The same start and end means all day.' : w.start > w.end ? 'Runs overnight: the night belongs to the day it starts on.' : 'Within the same day.'}
                  </p>
                </fieldset>
              ))}
              <div className="flex flex-wrap items-end gap-3">
                <Button onClick={() => set({ schedule: { ...r.schedule, windows: [...r.schedule.windows, { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' }] } })} disabled={r.schedule.windows.length >= 28}>
                  <Icon name="plus" className="size-4" />
                  Add time window
                </Button>
              </div>
              <div className="max-w-sm">
                <Field label="Time zone" hint="Times above are read in this zone.">
                  <Select value={r.schedule.timezone ?? ''} onChange={(e) => set({ schedule: { windows: r.schedule.windows, ...(e.target.value && { timezone: e.target.value }) } })}>
                    <option value="">Site default</option>
                    {[...new Set([...(r.schedule.timezone ? [r.schedule.timezone] : []), ...zones])].map((z) => (
                      <option key={z} value={z}>
                        {z}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
            </div>
          )}
        </Panel>

        </Section>

        <Section layout="split" title="Repeats" description="Avoid a flood of alerts for the same thing.">
        <Panel>
          <div className="max-w-xs">
            <Field label="After an alert, wait" hint="Further matches inside this time count towards the same alert instead of raising a new one.">
              <Select value={r.cooldownSec} onChange={(e) => set({ cooldownSec: Number(e.target.value) })}>
                {cooldownOptions.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        </Panel>
        </Section>

        {problems.length > 0 && (
          <div role="alert" className="rounded-lg border border-warn/40 bg-warn/10 px-3.5 py-3 text-sm text-[#ffdf9f]">
            <ul className="list-disc pl-5">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </div>
        )}
        <ErrorNote error={error} />
        </div>

        <div className="mt-8 flex flex-wrap items-center gap-3 border-t border-line pt-5">
          <Button type="submit" variant="primary" busy={saving}>
            {ruleId ? 'Save rule' : 'Create rule'}
          </Button>
          <Button variant="ghost" onClick={() => navigate('/rules')}>
            Cancel
          </Button>
          <span className="flex-1" />
          {ruleId && (
            <Button variant="danger" onClick={() => void remove()}>
              Delete rule
            </Button>
          )}
        </div>
      </form>
    </div>
  );
}
