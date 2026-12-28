import { describe, expect, it } from 'vite-plus/test';

import { activityLane, describeEventType, eventCoordinate } from './model.ts';

describe('overview activity helpers', () => {
  it('assigns events to registry lanes', () => {
    expect(
      activityLane({ artifactKind: 'docker_image', eventType: 'docker.manifest.pushed' }),
    ).toBe('docker');
    expect(activityLane({ artifactKind: 'npm_package', eventType: 'npm.package.published' })).toBe(
      'npm',
    );
    expect(activityLane({ artifactKind: null, eventType: 'auth.login.succeeded' })).toBe(
      'dashboard',
    );
  });

  it('describes dotted event types', () => {
    expect(describeEventType('npm.package.published')).toBe('Package published');
    expect(describeEventType('auth.login_succeeded')).toBe('Login succeeded');
    expect(describeEventType('custom')).toBe('Custom');
  });

  it('labels workload and OIDC exchange events', () => {
    expect(describeEventType('workload.create')).toBe('Workload created');
    expect(describeEventType('workload.update')).toBe('Workload updated');
    expect(describeEventType('workload.enable')).toBe('Workload enabled');
    expect(describeEventType('workload.disable')).toBe('Workload disabled');
    expect(describeEventType('workload.delete')).toBe('Workload deleted');
    expect(describeEventType('workload.sessions.revoke')).toBe('Workload sessions revoked');
    expect(describeEventType('npm.workload_grant.create')).toBe('Workload access granted');
    expect(describeEventType('npm.workload_grant.update')).toBe('Workload access changed');
    expect(describeEventType('npm.workload_grant.delete')).toBe('Workload access removed');
    expect(describeEventType('npm.oidc.install_exchange.success')).toBe(
      'OIDC install token issued',
    );
    expect(describeEventType('npm.oidc.install_exchange.failure')).toBe(
      'OIDC install exchange failed',
    );
    expect(describeEventType('npm.oidc.exchange.success')).toBe('OIDC publish token issued');
    expect(describeEventType('npm.oidc.exchange.failure')).toBe('OIDC publish exchange failed');
    expect(activityLane({ artifactKind: null, eventType: 'workload.create' })).toBe('dashboard');
    expect(
      activityLane({ artifactKind: null, eventType: 'npm.oidc.install_exchange.success' }),
    ).toBe('npm');
  });

  it('builds npm and docker coordinates', () => {
    expect(
      eventCoordinate({ artifactKind: 'npm_package', packageName: '@acme/ui', version: '1.2.0' }),
    ).toBe('@acme/ui@1.2.0');
    expect(
      eventCoordinate({ artifactKind: 'docker_image', packageName: 'team/api', version: 'latest' }),
    ).toBe('team/api:latest');
    expect(
      eventCoordinate({
        artifactKind: 'docker_image',
        packageName: 'team/api',
        version: `sha256:${'a'.repeat(64)}`,
      }),
    ).toBe(`team/api@sha256:${'a'.repeat(64)}`);
    expect(eventCoordinate({ artifactKind: null, packageName: null, version: null })).toBeNull();
  });
});
