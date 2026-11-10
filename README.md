# Axya backend

The API of Axya, a research assistant for mathematics and science: accounts and passwordless sign-in, chats and projects, the assistant and its sources, papers and the PDF reader's text, recordings, connections to GitHub, Google Drive, and Dropbox, plans and billing, notifications, live collaboration, and the operators' panel. It is a NestJS 11 app in TypeScript with Prisma 7 on Postgres, and it works with the `frontend` (the site and the app), `server` (the Python service for scanned papers and speech), and `docs` repositories.

## Run it

You need Node 22.13 or later and a Postgres database. Redis and an S3-compatible bucket are needed for live collaboration across several server copies and for uploads.

```bash
npm install
cp .env.example .env.development   # then fill it in
NODE_ENV=development npx prisma migrate deploy
NODE_ENV=development npm run seed:dev
npm run start:dev
```

The API is then at [localhost:2341](http://localhost:2341). The seed writes a small development world where each feature has one concrete example: a dozen historical scientists at example.org, five projects, and ten chats (a cited paper, a scan, a seminar recording, a linked source, artifacts, deep research, Fusion, a shared chat), with a library and enough admin data to read. `npm run seed:demo` also reads three papers from arXiv; `npm run seed:dev` is the same seed without that. It refuses to run outside development and is safe to run twice.

Outside production nothing costs money or reaches people by default: mail is sent through Resend when its key is set, except to seeded and example addresses, which are only logged; tests never send mail; and answers on the platform's own model keys come from a local test model (`AI_CHAT_LIVE_IN_DEV=true` uses the real models).

## Environment variables

`.env` holds what every environment shares, and `.env.development` or `.env.production` what differs; the per-environment file is read first, and an empty value never hides a set one (`src/common/env.ts`). `.env.example` lists every variable. The operators' panel (System) shows which are set and what each one changes when it is missing (`src/admin/config-check.ts`).

## Webhooks

| Address | From |
| --- | --- |
| `/billing/webhook` | Stripe |
| `/email/webhook` | Resend |
| `/students/webhook/sheerid` | SheerID |

Each is verified with its provider's signing secret, and refused when that secret is not set.

Paid plans can be paused with `BILLING_PLANS_ACTIVE` (anything but `true` pauses them): checkout, the Stripe portal, plan changes, and student verification are refused with 503 `billing_paused`, and the site says paid plans are coming soon.

## Tests

```bash
npm test             # unit tests
npm run test:e2e     # tests through the HTTP routes
npm run lint
```

To check the site in a browser as the seeded tester without the sign-in form (which mails a code), `node scripts/dev-token.mjs [email]` prints a development access token; it reads `.env.development` and refuses anything else. The frontend's `npm run smoke` takes it as `AXYA_TOKEN`.

## Database changes

Change `prisma/schema.prisma`, write the migration with `NODE_ENV=development npx prisma migrate diff --from-config-datasource --to-schema=prisma/schema.prisma --script` into a new folder under `prisma/migrations/`, apply it with `NODE_ENV=development npx prisma migrate deploy`, and check that the same diff then prints an empty migration. Production applies migrations on deploy.

## License

Axya is free software under the GNU Affero General Public License, version 3 only. See [LICENSE](LICENSE).
