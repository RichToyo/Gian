# im-web Day 0 contract

`src/api/contract.ts` mirrors `Gian-IM/server/internal/webapi/dto.go`. The frozen V1 surface is additive only. JSON fixtures in `src/mocks/fixtures` are development and test inputs, not production credentials or service behavior.

## Public English requirement for T3, T4, and T5

`node scripts/check-public-english.mjs` scans every tracked blob at `HEAD`, not a curated source list. It therefore scans all of `packages/im-web`, including source, comments, JSON fixtures, filenames, and any future i18n files. Keep these files English-safe: no Han characters and no Unicode escapes or HTML entities that decode to Han. Commit before running the gate so it scans the new files.

The existing `packages/web/src/i18n` convention is English-only: `index.tsx` always selects `EN` from `en.ts`. It is not a Chinese-copy exemption. The checker excludes top-level `docs/`, but that is documentation storage and not a valid runtime localization location. Chinese V1 UI copy needs an explicit repository policy change or an approved generated/private localization input; do not hide it in `im-web`, existing i18n files, escapes, or fixtures.

`pnpm-workspace.yaml` already includes `packages/*`, so `im-web` is discovered without a workspace edit. Do not run `pnpm install` or change `pnpm-lock.yaml` during Day 0. T4 must add dependencies only through the separately approved package setup and preserve the existing workspace overrides and build dependency settings.

## Ownership

- T3 owns `src/admin/**` and the backend admin registration.
- T4 owns the remaining `im-web` scaffold except `src/features/ask/**`.
- T5 owns `src/features/ask/**` and the ask bridge.
- Capability-gated controls are omitted, not disabled. V1 has no forward, passkey, Web Push, bot management, local file opening, message delete, inline pin, Later, or translation surface.
