# `@ipab/hub-ui`

Private workspace package providing the static web frontend assets for
`ipab hub ui`.

## Role

- Builds the React + Tailwind CSS Hub Owner UI bundle into `dist/` (`hub-ui.js`
  and `hub-ui.css`).
- `@ipab/cli` copies these built assets into `apps/cli/dist/hub-ui/` during its
  build step while keeping the loopback BFF and static asset serving logic in
  `apps/cli/src/hub-ui.ts`.
- Keeps frontend dependencies (`react`, `vite`, `tailwindcss`, `radix-ui`,
  `lucide-react`, `jsdom`) isolated from `@ipab/cli`.
- Post-GA, this package is positioned to evolve into a built-in IPAB App Bundle.
