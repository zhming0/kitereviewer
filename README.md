# KiteReviewer

KiteReviewer is a local tool for setting up AI pull request reviewers that run on Buildkite. The goal is to name a reviewer, choose GitHub repositories and a model, then close your laptop while reviews keep running.

This is the initial TypeScript scaffold. The CLI prints help. The [design](docs/design.md) describes the planned setup wizard and review runtime. No npm release is available yet.

## Develop locally

Use Node.js 22.18 or newer and npm.

```sh
npm ci
npm run check
npm start -- --help
```

The local command lives in `cli/`. The browser wizard belongs in `web/`, the Buildkite worker in `runtime/`, and configuration shared by both in `shared/`.
