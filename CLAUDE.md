# Working in this repo

Read `README.md` first - it explains what this app is, its stack, and its
environment variables. This is the Discernt newsroom at editorial.dot1.media; note it uses TWO databases (DATABASE_URL for editorial, NEWS_DATABASE_URL for published stories).

## Conventions that matter here

- Deploys on Vercel on a push to `main`. Commits that trigger a deploy are
  authored as `contact@dot1.media`.
- This uses the repo's own Next.js version, which may differ from older Next. Before writing code, read the relevant guide under `node_modules/next/dist/docs/`.
- Secrets live in the Vercel project, never in the repo. Keep `.env*` out of git
  (`.env.example` is the template to copy).
- Part of the Dot One Media suite: the apps share a signed `dot1_admin` session
  cookie on `.dot1.media` and Neon Postgres. Don't break that contract.
