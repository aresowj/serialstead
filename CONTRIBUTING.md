# Contributing

Thanks for your interest in Serialstead. Bug reports, documentation fixes, and
focused pull requests are welcome.

## Development setup

Requirements:

- Node.js 24 (see `.github/workflows/ci.yml` for the exact version)
- Python 3.12 (standard library only — no third-party Python packages)
- npm

Install dependencies from the lockfile:

```bash
npm ci
```

## Checks and tests

The same checks run in CI:

```bash
npm run check:ui        # verify committed public/ matches src/ui
npx tsc --noEmit        # TypeScript type check
npm test                # build UI, then worker and Python tests
```

Targeted test runs:

```bash
npm run test:worker     # rebuild UI and run tests/worker
npm run test:python     # run Python unittest suite
```

`public/` is generated and committed. If you change anything under `src/ui/**`,
rebuild it and commit the resulting diff:

```bash
npm run build:ui
npm run check:ui
```

Do not hand-edit files under `public/`. For most PRs, only `src/`, `scripts/`,
and `tests/` change and `public/` should stay untouched.

## Commits and pull requests

- Use conventional commit subjects such as `fix(ui): ...`, `feat(cli): ...`,
  `docs: ...`, or `chore: ...`.
- Keep each pull request focused; avoid unrelated formatting or generated
  changes.
- Fill out the pull request template, including the commands you ran and
  whether `public/` was rebuilt.
- Do not commit secrets, tokens, real hostnames, credentials, personal
  information, or database dumps.
- Preserve existing storage keys, API headers, routes, and database names unless
  the change explicitly and carefully migrates them.

## Before opening a pull request

- [ ] `npm run check:ui` passes with no unexpected `public/` diff.
- [ ] `npx tsc --noEmit` passes.
- [ ] `npm test` passes.
- [ ] Changes stay within the scope described in the pull request.
- [ ] No secrets, personal data, or credentials are included.
