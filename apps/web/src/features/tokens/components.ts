import type { H } from '@/ui/document.ts';

import { field, state } from '@/ui/elements.ts';

/**
 * Lifetime and description are shared by all token creation flows.
 */
export function tokenFields(h: H, issuanceId: string) {
  return [
    h.input.attrs({ type: 'hidden', name: 'issuanceId', value: issuanceId }),
    field(h, 'name', 'Name'),
    field(h, 'description', 'Description', { value: '', type: 'text', required: false }),
    field(h, 'expiresInDays', 'Expires in days · blank for no expiry', {
      value: '30',
      type: 'number',
      required: false,
    }),
  ];
}

/**
 * Expired credentials cannot be mistaken for active credentials.
 */
export function tokenState(
  h: H,
  t: { revokedAt: number | null; expiresAt: number | null },
  now: number,
) {
  if (t.revokedAt !== null) {
    return state(h, 'revoked');
  }

  if (t.expiresAt === null) {
    return state(h, 'active');
  }
  if (t.expiresAt <= now) {
    return state(h, 'expired');
  }

  return state(h, t.expiresAt <= now + 1_209_600 ? 'expiring soon' : 'active');
}
