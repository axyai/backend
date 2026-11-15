// `node scripts/dev-token.mjs [email]`: an access token for a seeded account in the development database, for checks that sign a browser in without the sign-in form (which sends a code by mail). It reads .env.development, looks the account up (read only), and prints a token signed the way the API signs one, valid for a day and with no session, which the API accepts only outside production. It refuses to run against anything but development. Use it in a command substitution so the token is never shown: `AXYA_TOKEN=$(node ../backend/scripts/dev-token.mjs) npm run smoke`.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

const root = path.resolve(import.meta.dirname, "..");
const require = createRequire(path.join(root, "package.json"));
if ((process.env.NODE_ENV ?? "development") !== "development") {
  console.error("dev-token signs development tokens only; NODE_ENV is not development.");
  process.exit(1);
}
const env = require("dotenv").parse(fs.readFileSync(path.join(root, ".env.development")));
if (!env.JWT_SECRET || !env.DATABASE_URL) {
  console.error(".env.development has no JWT_SECRET or DATABASE_URL.");
  process.exit(1);
}
const { Client } = require("pg");
const jwt = require("jsonwebtoken");
const email = process.argv[2] ?? "razz@axya.org";
const client = new Client({ connectionString: env.DATABASE_URL });
await client.connect();
try {
  const { rows } = await client.query("select id, email, username from users where email = $1", [email]);
  if (!rows[0]) {
    console.error(`There is no account ${email} in the development database. Seed it with npm run seed:dev.`);
    process.exit(1);
  }
  const user = rows[0];
  process.stdout.write(jwt.sign({ sub: user.id, email: user.email, username: user.username, typ: "access", jti: randomUUID() }, env.JWT_SECRET, { expiresIn: 86400 }));
} finally {
  await client.end();
}
