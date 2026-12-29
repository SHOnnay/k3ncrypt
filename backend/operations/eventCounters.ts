import type { WakeResult } from '../push/wakeDispatcher';

/**
 * Counters behind GET /api/metrics. Keep this file free of runtime imports: operations/metrics imports the push modules,
 * and the push modules count here, so an import back would be a cycle (that left privateWake half-loaded on 2026-12-02).
 * Only fixed names from this list can be counted, so a caller can never smuggle data into a metric name.
 */
const EVENTS = ['envelope_stored', 'envelope_discarded_removed_contact', 'envelope_refused', 'contact_removed', 'call_wake_requested', 'call_relay_credentials_issued',
  'join_accepted', 'join_rejected_malformed-request', 'join_rejected_room-control', 'join_rejected_routing-authorization', 'join_rejected_device-proof',
  'join_rejected_device-socket-limit', 'join_rejected_invalid-channel', 'join_rejected_channel-full', 'join_rejected_room-transport-conflict', 'wake_schema_not_ready',
  'signup_accepted', 'signup_refused_address', 'signup_refused_global',
  'files_store_unavailable', 'files_global_cap_refused', 'files_orphan_chunks_deleted'] as const;
export type MetricEvent = typeof EVENTS[number];

const KINDS = ['ring', 'cancel'] as const;
const DROP_REASONS = ['disabled', 'error', 'cancel-unknown', 'busy', 'schema-not-ready', 'no-route', 'self'] as const;
const RESULTS = ['disabled', 'busy', 'coalesced', 'throttled', 'accepted', 'failed', 'expired', 'rejected', 'timeout', 'retry', 'rate-limited', 'deferred'] as const satisfies readonly WakeResult[];
export type CallWakeDropReason = typeof DROP_REASONS[number];
type Kind = typeof KINDS[number];
type Diagnostics = {
  call_wake_dropped: { kind: Kind; reason: CallWakeDropReason };
  call_wake_result: { kind: Kind; result: WakeResult };
  push_route_capture_skipped: { reason: 'no-db' | 'push-off' | 'busy' | 'schema-not-ready' } | { reason: 'no-device-auth'; transport: 'mux' | 'legacy' };
};
const DIAGNOSTIC_EVENTS: readonly string[] = [
  ...KINDS.flatMap((kind) => [...DROP_REASONS.map((reason) => `call_wake_dropped_${kind}_${reason}`), ...RESULTS.map((result) => `call_wake_result_${kind}_${result}`)]),
  ...['no-db', 'push-off', 'busy', 'schema-not-ready', 'no-device-auth_mux', 'no-device-auth_legacy'].map((reason) => `push_route_capture_skipped_${reason}`),
];

const names = [...EVENTS, ...DIAGNOSTIC_EVENTS];
const counts = new Map<string, number>(names.map((name) => [name, 0]));
const add = (name: string, by = 1): number => { const next = Math.min(Number.MAX_SAFE_INTEGER, (counts.get(name) ?? 0) + by); counts.set(name, next); return next; };

export const countEvent = (name: MetricEvent, by = 1): void => { add(name, by); };
export const countJoinRejection = (code: string): void => {
  const name = `join_rejected_${code}`;
  if ((EVENTS as readonly string[]).includes(name)) countEvent(name as MetricEvent);
};

/** Lines logged per distinct outcome and process start. After that the outcome is only counted. */
export const DIAGNOSTIC_LINES = 5;
/**
 * K3-802: a log line per call or join is a timeline of people's activity, so each outcome is counted and only its first
 * few lines are written. `fields` are fixed codes, never ids; `error` (an error class name) goes to the line only.
 */
export const diagnose = <E extends keyof Diagnostics>(event: E, fields: Diagnostics[E], error?: string): void => {
  const name = [event, ...Object.values(fields)].join('_');
  if (!counts.has(name)) return;
  if (add(name) <= DIAGNOSTIC_LINES) console.log(event, error === undefined ? fields : { ...fields, error });
};

export const eventCounts = (): Record<string, number> => Object.fromEntries(counts);
export const testOnlyResetMetrics = (): void => { for (const name of names) counts.set(name, 0); };
