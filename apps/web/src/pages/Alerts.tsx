import { Empty, PageHeader } from '../components/ui';

/** Placeholder. Incident alerts replace this page in a later release. */
export function AlertsPage() {
  return (
    <div>
      <PageHeader title="Alerts" />
      <Empty icon="bell" title="Alerts arrive here">
        Incidents from your cameras will be listed here, newest first. Nothing to review yet.
      </Empty>
    </div>
  );
}
