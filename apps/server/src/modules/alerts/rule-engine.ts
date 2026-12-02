import { inSchedule } from '@unoview/device-sdk';
import type { AlertRule, EngineEvent } from './types.js';

/**
 * Pure rule matching: (event, rules, now) -> matched rules. No I/O, no clock, so every
 * edge case (overnight windows, time zones, filters) is unit-testable.
 * Cooldown/dedupe is stateful and lives in AlertService.
 */
export function matchRules(event: EngineEvent, rules: readonly AlertRule[], now: Date, defaultTimezone: string): AlertRule[] {
  // A 'stop' closes a condition; it never raises an alert.
  if (event.action === 'stop') return [];
  return rules.filter((r) => ruleMatches(event, r, now, defaultTimezone));
}

export function ruleMatches(event: EngineEvent, rule: AlertRule, now: Date, defaultTimezone: string): boolean {
  if (!rule.enabled || rule.siteId !== event.siteId) return false;
  if (rule.source !== event.source) return false;
  if (event.ruleId !== undefined && event.ruleId !== rule.id) return false;
  if (!rule.eventKinds.includes(event.kind)) return false;
  if (rule.cameraIds !== null) {
    if (event.cameraId === null || !rule.cameraIds.includes(event.cameraId)) return false;
  }
  if (rule.objectTypes.length) {
    const t = event.objectType?.toLowerCase();
    if (!t || !rule.objectTypes.some((o) => o.toLowerCase() === t)) return false;
  }
  return inSchedule(rule.schedule, now, defaultTimezone);
}

export { localTime, inSchedule } from '@unoview/device-sdk';
