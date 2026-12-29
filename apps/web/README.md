# Tarlane dashboard

The dashboard Worker renders packages, images, access grants and audit logs
as HTML with Effect UI. Links and forms work on the server. Browser components
add the page finder, table controls and editors where a page needs them.

## Run and test

Follow [local development](../../README.md#local-development) to start the
stack. Open the printed dashboard URL and register the [sign-in callback](../../README.md#dashboard-login)
with that origin. The dashboard shares D1 and R2 with both registry Workers.

From the repository root, run the component, service and HTTP tests without
signing in to a provider.

```sh
pnpm --filter @tarlane/web test run
```

For browser changes, follow the [Chromium setup](../../CONTRIBUTING.md),
then run `pnpm test:browser`. It builds the dashboard first. The browser suite
uses a local admin session and disposable D1 data.

## Follow a request

1. [The Worker](src/app/worker.server.ts) validates the origin and dispatches
   [provider endpoints](src/server/auth/endpoints.ts) before the dashboard.
2. [The dashboard](src/app/dashboard.ts) runs one Effect for a page request.
   It resolves the viewer, matches the URL, loads authorized data and renders
   the response. The [runtime](src/server/runtime/bridge.server.ts) maps
   failures to redirects, safe messages or a reference for the logs.
3. Each [feature](src/features) owns its page, data types, operations and
   tests. A page returns a title and a pure `draw(h)` view. Share services
   across features through [server/services](src/server/services).
4. [The layout](src/app/layout.ts) adds the navigation and account controls.
   [The HTML renderer](src/ui/document.ts) renders static markup without
   serialized props. [The browser entry](src/browser/entry.ts) mounts
   enhancements only where their controls exist.

## Add a page

Shared controls for [access](src/features/access/components.ts) and
[tokens](src/features/tokens/components.ts) live alongside their pages. For a
package mutation, follow the [handler](src/features/packages/operations.server.ts)
to the [queries](src/features/packages/queries.server.ts) and the specific write
operation, such as [yank](src/features/packages/yank.server.ts) or
[purge](src/features/packages/purge.server.ts).

Start with [activity](src/features/activity/page.ts) for a read-only page or
[users](src/features/users/page.ts) for an editable collection. Keep the
loader and view together while they stay small. Move reusable views and pure
model transformations into the same feature. Put shared markup in
[ui](src/ui) and register the URL in the dashboard and navigation.

Use `Effect.fn` for operations. Decode input with Effect Schema, authorize the
actor and read D1 through [the shared SQL service](../../packages/db/README.md#querying-d1).
Use bounded `Effect.all` for independent reads. Return the Effect to the
caller so request logging, errors and service lifetimes stay intact.

For a mutation, register its handler in [mutations](src/app/mutations.ts)
and its allowed source pages in [actions](src/app/actions.ts). Decode form
values in [inputs](src/app/inputs.ts) and validate the resulting command in
the feature. Check permissions in the operation even when the form is hidden.
One-time secrets belong in the immediate response only.

## Add an interaction

Use [the page finder](src/browser/finder.ts) as a small example of
`Html.component` with typed props, model, messages and view. Keep focus and
dialog lifecycle in the [browser adapter](src/browser/navigation.ts). Move
focus to the search field on open, support Escape and return focus to the
trigger on close. Release each browser host on page exit. Browser modules
can use Effect UI. Keep Worker services, server-rendered views and feature
modules out of the browser and shared helpers.

Keep edit forms, validation errors and cancellation controls beside the
resource being edited. Verify destructive confirmations on the server.
Permanent package removal requires the exact package name.

For a single choice, use [`pick`](src/ui/elements.ts) with a visible label
and strings or `[value, label]` pairs. Keep the radio group usable until
[RegistrySelect](src/browser/select.ts) mounts. A highlighted option only
changes the submitted value when selected. Validate the choice on the server.
Use checkboxes for independent permissions. Cover keyboard navigation,
cancellation and submitted values in the [selection tests](src/browser/select.spec.ts).

## Check access and session changes

Review [origin checks](src/app/origin.ts), [role checks](src/server/auth/roles.server.ts)
and [response headers](src/server/security-headers.ts) alongside the
[Worker tests](src/app/worker.server.spec.ts). Exercise both a permitted request
and a direct submission by a user who lacks the required role.
Use the [test runtime](src/test/runtime.ts) to supply a viewer and request
context. [Test bindings](src/test/bindings.ts) provide local D1 and R2 doubles.
