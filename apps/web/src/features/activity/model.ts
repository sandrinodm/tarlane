import type { AuditEvent } from '@/features/registry/model.ts';

/**
 * Registry an activity entry belongs to.
 */
export type ActivityLane = 'npm' | 'docker' | 'dashboard';

/**
 * Picks the registry lane for an audit event from its artifact kind or event name.
 */
export function activityLane(event: Pick<AuditEvent, 'artifactKind' | 'eventType'>): ActivityLane {
  if (event.artifactKind === 'docker_image' || event.eventType.startsWith('docker.')) {
    return 'docker';
  }

  if (event.artifactKind?.startsWith('npm_') === true || event.eventType.startsWith('npm.')) {
    return 'npm';
  }

  return 'dashboard';
}

/**
 * Sentence-case labels for events whose dotted name reads poorly on its own.
 */
const eventTypeLabels = new Map<string, string>([
  ['workload.create', 'Workload created'],
  ['workload.update', 'Workload updated'],
  ['workload.enable', 'Workload enabled'],
  ['workload.disable', 'Workload disabled'],
  ['workload.delete', 'Workload deleted'],
  ['workload.sessions.revoke', 'Workload sessions revoked'],
  ['npm.workload_grant.create', 'Workload access granted'],
  ['npm.workload_grant.update', 'Workload access changed'],
  ['npm.workload_grant.delete', 'Workload access removed'],
  ['npm.oidc.exchange.success', 'OIDC publish token issued'],
  ['npm.oidc.exchange.failure', 'OIDC publish exchange failed'],
  ['npm.oidc.install_exchange.success', 'OIDC install token issued'],
  ['npm.oidc.install_exchange.failure', 'OIDC install exchange failed'],
]);

/**
 * Turns a dotted event type such as `npm.package.published` into a sentence fragment such as
 * "Package published".
 */
export function describeEventType(eventType: string): string {
  const label = eventTypeLabels.get(eventType);
  if (label !== undefined) {
    return label;
  }

  const parts = eventType.split('.');
  const words = (
    parts.length > 1 && ['npm', 'docker', 'dashboard', 'auth'].includes(parts[0] ?? '')
      ? parts.slice(1)
      : parts
  )
    .join(' ')
    .replaceAll('_', ' ')
    .trim();
  return words === '' ? eventType : words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Builds the registry coordinate for an event, such as `pkg@1.0.0` or `team/api:latest`, or null
 * when the event has no artifact.
 */
export function eventCoordinate(
  event: Pick<AuditEvent, 'artifactKind' | 'packageName' | 'version'>,
): string | null {
  if (event.packageName === null) {
    return null;
  }

  if (event.version === null) {
    return event.packageName;
  }

  if (event.artifactKind !== 'docker_image') {
    return `${event.packageName}@${event.version}`;
  }

  // A Docker version that already contains a colon is a digest, which is joined with @.
  // Anything else is a tag, which is joined with :.
  const separator = event.version.includes(':') ? '@' : ':';
  return `${event.packageName}${separator}${event.version}`;
}
