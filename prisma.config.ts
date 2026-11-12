import { defineConfig } from 'prisma/config';
import { loadEnvFiles } from './src/common/env';

// The same env files the app loads, in the same order, so `npx prisma migrate ...` targets the database the running backend uses.
loadEnvFiles();

export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    url: process.env.DATABASE_URL!,
  },
});
