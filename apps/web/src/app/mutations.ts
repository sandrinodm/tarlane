import type { Context, Load } from '@/ui/elements.ts';

import {
  createDockerRepositoryGrantHandler,
  deleteDockerRepositoryGrantHandler,
  updateDockerRepositoryGrantRoleHandler,
} from '@/features/access/docker/operations.server.ts';
import {
  createPublishGrantHandler,
  deletePublishGrantHandler,
  updatePublishGrantRoleHandler,
} from '@/features/access/publish/operations.server.ts';
import {
  createWorkloadGrantHandler,
  deleteWorkloadGrantHandler,
  updateWorkloadGrantHandler,
} from '@/features/access/workload/operations.server.ts';
import {
  deleteDockerManifestHandler,
  deleteDockerTagHandler,
  setDockerRepositoryVisibilityHandler,
} from '@/features/images/operations.server.ts';
import {
  archiveOrganizationHandler,
  createOrganizationHandler,
  restoreOrganizationHandler,
  updateOrganizationHandler,
} from '@/features/organizations/operations.server.ts';
import {
  deleteDistTagHandler,
  deprecatePackageVersionHandler,
  finishPackageYankHandler,
  purgePackageHandler,
  setDistTagHandler,
  setPackageVisibilityHandler,
  yankPackageVersionHandler,
} from '@/features/packages/operations.server.ts';
import { updateNpmPassthroughSettingsHandler } from '@/features/registry/operations.server.ts';
import { cleanupPublishAttemptsHandler } from '@/features/releases/operations.server.ts';
import {
  createDockerCredentialHandler,
  revokeDockerCredentialHandler,
} from '@/features/tokens/docker/operations.server.ts';
import { createTokenHandler, revokeTokenHandler } from '@/features/tokens/npm/operations.server.ts';
import {
  createUserHandler,
  createUserTokenHandler,
  deleteUserHandler,
  revokeUserSessionHandler,
  revokeUserTokenHandler,
  unlinkUserIdentityHandler,
  updateUserProfileHandler,
  updateUserRoleHandler,
} from '@/features/users/operations.server.ts';
import {
  createWorkloadHandler,
  deleteWorkloadHandler,
  revokeWorkloadSessionsHandler,
  setWorkloadEnabledHandler,
  updateWorkloadHandler,
} from '@/features/workloads/operations.server.ts';
import { invalid, WebError } from '@/server/runtime/errors.server.ts';
import { code, link, path } from '@/ui/elements.ts';
import { Effect, Schema } from 'effect';

import { acceptsAction } from './actions.ts';
import { payload } from './inputs.ts';
import { documentResponse } from './layout.ts';

/**
 * Explicit write allowlist. Read methods and internal helpers have no POST endpoint.
 */
const commands = Object.freeze({
  deleteDockerTag: deleteDockerTagHandler,
  deleteDockerManifest: deleteDockerManifestHandler,
  setDockerRepositoryVisibility: setDockerRepositoryVisibilityHandler,
  createDockerRepositoryGrant: createDockerRepositoryGrantHandler,
  updateDockerRepositoryGrantRole: updateDockerRepositoryGrantRoleHandler,
  deleteDockerRepositoryGrant: deleteDockerRepositoryGrantHandler,
  createDockerCredential: createDockerCredentialHandler,
  revokeDockerCredential: revokeDockerCredentialHandler,
  createOrganization: createOrganizationHandler,
  updateOrganization: updateOrganizationHandler,
  archiveOrganization: archiveOrganizationHandler,
  restoreOrganization: restoreOrganizationHandler,
  setPackageVisibility: setPackageVisibilityHandler,
  setDistTag: setDistTagHandler,
  deleteDistTag: deleteDistTagHandler,
  deprecatePackageVersion: deprecatePackageVersionHandler,
  yankPackageVersion: yankPackageVersionHandler,
  finishPackageYank: finishPackageYankHandler,
  purgePackage: purgePackageHandler,
  createPublishGrant: createPublishGrantHandler,
  updatePublishGrantRole: updatePublishGrantRoleHandler,
  deletePublishGrant: deletePublishGrantHandler,
  updateNpmPassthroughSettings: updateNpmPassthroughSettingsHandler,
  createToken: createTokenHandler,
  revokeToken: revokeTokenHandler,
  createWorkloadGrant: createWorkloadGrantHandler,
  updateWorkloadGrant: updateWorkloadGrantHandler,
  deleteWorkloadGrant: deleteWorkloadGrantHandler,
  cleanupPublishAttempts: cleanupPublishAttemptsHandler,
  createUser: createUserHandler,
  updateUserProfile: updateUserProfileHandler,
  updateUserRole: updateUserRoleHandler,
  deleteUser: deleteUserHandler,
  revokeUserSession: revokeUserSessionHandler,
  unlinkUserIdentity: unlinkUserIdentityHandler,
  revokeUserToken: revokeUserTokenHandler,
  createUserToken: createUserTokenHandler,
  createWorkload: createWorkloadHandler,
  updateWorkload: updateWorkloadHandler,
  setWorkloadEnabled: setWorkloadEnabledHandler,
  revokeWorkloadSessions: revokeWorkloadSessionsHandler,
  deleteWorkload: deleteWorkloadHandler,
});

/**
 * Only explicitly registered mutations can be dispatched.
 */
export type Action = keyof typeof commands;

/**
 * Maximum encoded request size in bytes.
 */
const FORM_LIMIT = 128 * 1024;

/**
 * Reason that finish forms of earlier dashboard versions submitted with the ordinary yank action.
 * Without the `intent` field of the current yank form it cannot be told apart from a new yank,
 * which could remove a version published again since the page was opened.
 */
const LEGACY_FINISH_YANK_REASON = 'Finish yank';

/**
 * Scalar form envelope before domain-specific decoding.
 */
const inputSchema = Schema.Record(Schema.String, Schema.String);

/**
 * Never allow an inherited property name to select a function.
 */
function isAction(key: string): key is Action {
  return Object.hasOwn(commands, key);
}

/**
 * Enforce the byte limit even when the browser sends a chunked body.
 */
async function formText(request: Request) {
  const reader = request.body;
  if (!reader || Number(request.headers.get('Content-Length')) > FORM_LIMIT) {
    throw invalid('Form size is invalid.');
  }

  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  await reader.pipeTo(
    new WritableStream<Uint8Array>({
      write(bytes) {
        size += bytes.byteLength;
        if (size > FORM_LIMIT) {
          throw invalid('The form is too large.');
        }

        text += decoder.decode(bytes, { stream: true });
      },
    }),
  );
  return text + decoder.decode();
}

/**
 * Whether a form may be the finish form of an earlier dashboard version.
 */
function isLegacyFinishYank(fields: typeof inputSchema.Type) {
  return (
    fields.action === 'yankPackageVersion' &&
    fields.intent !== 'yank' &&
    fields.reason?.trim() === LEGACY_FINISH_YANK_REASON
  );
}

/**
 * Decode the bounded form envelope. Each handler applies its own domain schema.
 */
async function readForm(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded') {
    throw invalid('Expected a dashboard form.');
  }

  const encoded = await formText(request);
  const values = new URLSearchParams(encoded);
  const fields = Schema.decodeSync(inputSchema)(Object.fromEntries(values));
  const action = fields.action ?? '';
  if (values.getAll('action').length !== 1) {
    throw invalid('Expected one action.');
  }

  if (!isAction(action)) {
    throw invalid('Unknown action.');
  }
  if (
    (/^(?:delete|revoke|unlink|archive|purge|yank|finishPackageYank|setPackageVisibility|setDockerRepositoryVisibility|updateUserRole)/u.test(
      action,
    ) ||
      (action === 'setWorkloadEnabled' && fields.enabled !== 'true')) &&
    fields.confirm !== action
  ) {
    throw invalid('Confirm this action to continue.');
  }

  if (isLegacyFinishYank(fields)) {
    throw invalid('This page is out of date. Reload it and try again.');
  }

  if (action === 'purgePackage' && fields.resource !== fields.packageName) {
    throw invalid('Enter the exact package name to confirm permanent removal.');
  }

  return { action, fields, values };
}

/**
 * Secrets and cleanup results have dedicated one-time responses. Never put them into redirects.
 */
export const write = Effect.fn('Dashboard.write')(function* (
  request: Request,
  ctx: Context,
): Load<Response> {
  const { action, fields, values } = yield* Effect.tryPromise({
    try: () => readForm(request),
    catch: (error) => (Schema.is(WebError)(error) ? error : invalid('Invalid dashboard form.')),
  });
  if (!acceptsAction(ctx.url.pathname, action)) {
    return yield* invalid('This action is unavailable on this page.');
  }

  const data = yield* Effect.try({
    try: () => payload(action, fields, values),
    catch: (error) => (Schema.is(WebError)(error) ? error : invalid('Invalid form fields.')),
  });
  const { user, url } = ctx;
  const back = url.pathname + url.search;
  if (
    action === 'createToken' ||
    action === 'createUserToken' ||
    action === 'createDockerCredential'
  ) {
    const issued = yield* commands[action](data);
    return yield* documentResponse(
      {
        title: 'Copy your token',
        draw: (h) =>
          h.section.children(
            h.p.children('Save this token now. It cannot be shown again.'),
            code(h, issued.secret),
            link(h, back, 'Done', 'primary'),
          ),
      },
      url,
      user,
    );
  }
  if (action === 'cleanupPublishAttempts') {
    const result = yield* cleanupPublishAttemptsHandler(data);
    return yield* documentResponse(
      {
        title: result.dryRun ? 'Cleanup preview' : 'Cleanup results',
        draw: (h) =>
          h.section.children(
            h.p.children(
              String(result.scanned),
              ' scanned · ',
              String(result.attemptsUpdated),
              ' attempts · ',
              String(result.r2Deleted),
              ' objects · ',
              String(result.r2Skipped),
              ' kept',
            ),
            link(h, back, 'Back to releases'),
          ),
      },
      url,
      user,
    );
  }

  if (action === 'purgePackage') {
    const result = yield* purgePackageHandler(data);
    if (result.r2DeleteFailedCount > 0) {
      // The form script shows only the alert of a response, so the alert has to name the files.
      return yield* documentResponse(
        {
          title: 'Purged with leftover files',
          draw: (h) =>
            h.section.children(
              h.p
                .attr('role', 'alert')
                .children(
                  'Purged, but some stored files could not be deleted. The audit log lists them too. Remove these from the bucket: ',
                  result.r2DeleteFailed.map((file) => file.r2Key).join(', '),
                ),
              link(h, fields.version ? back : '/npm/packages', 'Back to packages'),
            ),
        },
        url,
        user,
      );
    }

    return redirect(request, fields.version ? back : '/npm/packages');
  }

  let destination = back;
  if (action === 'createWorkload') {
    const workload = yield* createWorkloadHandler(data);
    destination = path('/workloads', workload.id);
  } else {
    yield* commands[action](data);
    if (action === 'deleteWorkload') {
      destination = '/workloads';
    }
    if (action === 'deleteUser') {
      destination = '/users';
    }
  }

  return redirect(request, destination);
});

/**
 * Sends the browser to the next page after a write. Enhanced forms read the location from a header.
 */
function redirect(request: Request, destination: string) {
  return request.headers.get('X-Dashboard-Form') === '1'
    ? new Response(null, { status: 204, headers: { 'X-Dashboard-Location': destination } })
    : new Response(null, { status: 303, headers: { Location: destination } });
}
