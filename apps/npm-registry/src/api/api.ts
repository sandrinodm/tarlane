import { HttpApi, OpenApi } from 'effect/http-api';

import { AccountsGroup } from '../routes/accounts/api.ts';
import { AttestationsGroup } from '../routes/attestations/api.ts';
import { AuditGroup } from '../routes/audit/api.ts';
import { ChangesGroup } from '../routes/changes/api.ts';
import { DownloadsGroup } from '../routes/downloads/api.ts';
import { FilesGroup } from '../routes/files/api.ts';
import { HealthGroup } from '../routes/health/api.ts';
import { HooksGroup } from '../routes/hooks/api.ts';
import { KeysGroup } from '../routes/keys/api.ts';
import { OidcGroup } from '../routes/oidc/api.ts';
import { PackagesGroup } from '../routes/packages/api.ts';
import { SearchGroup } from '../routes/search/api.ts';
import { StageGroup } from '../routes/stage/api.ts';
import { TrustGroup } from '../routes/trust/api.ts';
import { WhoamiGroup } from '../routes/whoami/api.ts';
import { RegistryAuth } from './security.ts';

/**
 * The npm registry HTTP API. Definition only: it imports no handler and no server code, so tooling
 * can build the OpenAPI document from it.
 *
 * Routing does not depend on the order of the groups, but the OpenAPI document lists paths in this
 * order and the API reference derives its sidebar sections and overview cards from it, so keep new
 * groups at the end.
 */
export const RegistryApi = HttpApi.make('TarlaneNpmRegistry')
  .add(
    HealthGroup,
    AuditGroup,
    SearchGroup,
    OidcGroup,
    WhoamiGroup,
    AccountsGroup,
    KeysGroup,
    AttestationsGroup,
    DownloadsGroup,
    ChangesGroup,
    HooksGroup,
    TrustGroup,
    StageGroup,
    FilesGroup,
    PackagesGroup,
  )
  .middleware(RegistryAuth)
  .annotateMerge(OpenApi.annotations({ title: 'Tarlane NPM Registry API', version: '0.1.0' }));
