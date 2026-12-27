# @tarlane/ts-config

Shared TypeScript configuration: one base and four presets. Extend the preset
for the environment that runs the code.

```json
{
  "extends": "@tarlane/ts-config/worker",
  "include": ["src/**/*.ts"]
}
```

| Preset                           | Globals and libraries                               |
| -------------------------------- | --------------------------------------------------- |
| [base](tsconfig.base.json)       | Common TypeScript and Effect diagnostics            |
| [worker](tsconfig.worker.json)   | Cloudflare Workers                                  |
| [vitest](tsconfig.vitest.json)   | Worker types, the Cloudflare test plugin and Vitest |
| [node](tsconfig.node.json)       | Node.js scripts and tooling                         |
| [browser](tsconfig.browser.json) | ESNext, the DOM and Vite+ client types              |

Keep package-specific paths, file lists and generated bindings in the consuming
project. The dashboard, for example, extends `browser` for
[its app](../../apps/web/tsconfig.json) and `node` for
[its tooling](../../apps/web/tsconfig.node.json).

Run `pnpm typecheck` from the repository root after changing a preset. It
checks workspace consumers and resolves all five configurations.
