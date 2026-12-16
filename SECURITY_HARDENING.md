# Axya API — Security Hardening Tracker

> **Goal**: Ship a secure beta by next week with an airtight foundation to build features on.
> **Last updated**: 2026-04-03

---

## Legend

| Symbol | Meaning |
|--------|---------|
| ✅ | Done — merged and verified |
| 🔧 | In progress |
| ⬜ | Not started |
| 🔴 | Critical — must fix before beta |
| 🟠 | High — should fix before beta |
| 🟡 | Medium — fix during beta or shortly after |
| 🟢 | Low — fix when convenient |

---

## Phase 0 — Completed Fixes (2026-04-03)

These have already been implemented and are in the codebase.

| # | Severity | Area | Issue | Fix Applied | Status |
|---|----------|------|-------|-------------|--------|
| 0-1 | 🔴 | `auth.module.ts` | Hardcoded JWT fallback `'your-secret-key'` | `JwtModule.registerAsync` with `ConfigService`; throws if `JWT_SECRET` missing | ✅ |
| 0-2 | 🔴 | `jwt.strategy.ts` | Same hardcoded fallback | Injected `ConfigService`; throws if missing | ✅ |
| 0-3 | 🔴 | `otp.service.ts` | OTP generated with `Math.random()` | Changed to `crypto.randomInt(100000, 999999)` | ✅ |
| 0-4 | 🔴 | `otp.service.ts` | OTP never deleted after use (replay attacks) | OTP deleted immediately after successful verification | ✅ |
| 0-5 | 🔴 | `otp.service.ts` | Old OTPs never cleaned up | All OTPs for email+purpose deleted before creating new one | ✅ |
| 0-6 | 🔴 | `auth.service.ts` | Refresh tokens stored in plaintext | SHA-256 hashed before storage | ✅ |
| 0-7 | 🔴 | `auth.service.ts` | Refresh token rotation TOCTOU race condition | Wrapped in `prisma.$transaction` (atomic find-and-revoke) | ✅ |
| 0-8 | 🔴 | `auth.service.ts` | Registration used separate inline token gen (no session created) | Unified to use `generateTokens()` — creates session + hashed token | ✅ |
| 0-9 | 🔴 | `auth.service.ts` | Token expiry wildly inconsistent (7d access, `expires_in` lied) | Centralized constants: 15 min access, 7 day refresh, `expires_in` is truthful | ✅ |
| 0-10 | 🟠 | `auth.service.ts` | Logout didn't clean up `UserSession` | Now deletes the session via `session_id` link | ✅ |
| 0-11 | 🟠 | `auth.controller.ts` | Registration didn't pass `req` for IP/UA tracking | Now passes `@Req() req` to `verifyRegistration` | ✅ |
| 0-12 | 🟠 | `auth.controller.ts` | Debug `test-email` endpoint (no auth, spam relay) | Removed entirely | ✅ |
| 0-13 | 🟠 | `otp.service.ts` | No brute-force protection on OTP verification | 5-attempt lockout with 15 min cooldown | ✅ |
| 0-14 | 🟠 | `otp.service.ts` | OTP codes logged to console in plaintext | All sensitive data removed from logs | ✅ |
| 0-15 | 🔴 | `users.service.ts` | Deleting a session did NOT revoke its refresh tokens | Now revokes tokens by `session_id` + IP fingerprint match | ✅ |
| 0-16 | 🔴 | `users.service.ts` | Delete-all-sessions didn't revoke any tokens | Now revokes all tokens (optionally excluding current session) | ✅ |
| 0-17 | 🟠 | `users.controller.ts` | `PATCH /me` accepted arbitrary body (`any`) | Whitelisted: `username`, `full_name`, `avatar_url`, `bio` | ✅ |
| 0-18 | 🟠 | `users.controller.ts` | `PATCH /me/security` accepted arbitrary body — 2FA bypass | Whitelisted: `password_reset_required` only | ✅ |
| 0-19 | 🔴 | `chats.controller.ts` | No `@UseGuards(JwtAuthGuard)` on most endpoints | Added class-level guard on all endpoints | ✅ |
| 0-20 | 🔴 | `chats.controller.ts` | `POST /chats` trusted `created_by` from body | Overridden with `req.user.id` | ✅ |
| 0-21 | 🔴 | `chats.controller.ts` | `GET /chats` used `userId` from query param | Uses `req.user.id` from JWT | ✅ |
| 0-22 | 🟠 | `web/lib/auth.ts` | Cookies expired in 30 days, sensitive data in logs | Cookie expiry: 1d access / 7d refresh; all `console.log` removed | ✅ |
| 0-23 | 🟡 | Prisma schema | `RefreshToken` not linked to `UserSession` | Added `session_id` FK with `onDelete: SetNull`, indexes | ✅ |
| 0-24 | 🟡 | Prisma schema | No audit log table | Added `AuditLog` model with 4 indexes | ✅ |
| 0-25 | 🟡 | `common/audit/` | No audit log service | Created `AuditLogService` + `AuditLogModule` (global) | ✅ |

---

## Phase 1 — Critical / Must Fix Before Beta 🔴

### 1.1 No Global `ValidationPipe` — ALL DTO Validation Is Dead Code

**Files**: `main.ts`
**Impact**: Every `class-validator` decorator across the entire API (`@IsEmail`, `@IsUUID`, `@Matches`, `@MaxLength`, etc.) does absolutely nothing. Any payload shape is accepted. This is the single highest-impact fix.

**Fix**:
```typescript
// In main.ts bootstrap(), after app creation:
import { ValidationPipe } from '@nestjs/common';

app.useGlobalPipes(new ValidationPipe({
  whitelist: true,            // Strip unknown properties
  forbidNonWhitelisted: true, // Reject requests with extra properties
  transform: true,            // Auto-transform to DTO instances
}));
```

| Status | Owner | ETA |
|--------|-------|-----|
| ⬜ | — | — |

---

### 1.2 `chat-participants` Controller — ZERO Authentication

**Files**: `chat-participants/chat-participants.controller.ts`, `chat-participants/chat-participants.service.ts`, all DTOs
**Impact**: Every endpoint is publicly accessible. Identity comes from request body/query — complete impersonation. An unauthenticated attacker can add/remove participants, send invite spam, accept invites as any user.

**Fix**:
- Add `@UseGuards(JwtAuthGuard)` at class level
- Replace all `requested_by` / `invited_by` / `user_id` body/query fields with `req.user.id` from JWT
- Update service methods to accept `userId` as a parameter from the controller
- Update DTOs to remove user identity fields

| Status | Owner | ETA |
|--------|-------|-----|
| ⬜ | — | — |

---

### 1.3 `project-members` Controller — ZERO Authentication

**Files**: `project-members/project-members.controller.ts`, `project-members/project-members.service.ts`, all DTOs
**Impact**: Identical to 1.2. Every endpoint publicly accessible. `PATCH :id` has zero auth AND zero authorization — direct privilege escalation to admin on any project.

**Fix**: Same pattern as 1.2:
- Add `@UseGuards(JwtAuthGuard)` at class level
- Replace body/query identity fields with `req.user.id`
- Add authorization check to `update()` in service (currently has none at all)
- Add role-based checks to `ensureCanManageProject` (currently any member can manage)

| Status | Owner | ETA |
|--------|-------|-----|
| ⬜ | — | — |

---

### 1.4 AI Controller — ZERO Authentication

**Files**: `ai/ai.controller.ts`
**Impact**: `POST /ai/chat` is completely unauthenticated. Anyone can burn your OpenAI/Anthropic credits and read PDF content from any chat.

**Fix**:
- Add `@UseGuards(JwtAuthGuard)` at class level
- Verify user has access to `chatDto.chatId` before fetching PDFs
- Add proper `ChatDto` validation decorators

| Status | Owner | ETA |
|--------|-------|-----|
| ⬜ | — | — |

---

### 1.5 Chats Controller — IDOR on Read/Update/Delete

**Files**: `chats/chats.controller.ts`
**Impact**: `findOne`, `update`, `remove`, `getChatMessages`, `getQuota`, `generateTitle` — all have auth but NO `verifyUserAccess()` call. Any authenticated user can read/modify/delete any chat.

**Fix**: Add `await this.chatsService.verifyUserAccess(req.user.id, id)` to every endpoint that takes `:id`.

Also fix `POST /:id/messages` on the chats controller — it does NOT call `verifyUserAccess` and trusts `user_id` from body (unlike the messages controller which does it correctly).

| Status | Owner | ETA |
|--------|-------|-----|
| ⬜ | — | — |

---

### 1.6 Messages Controller — `GET /messages` Dumps Entire Database

**Files**: `messages/messages.controller.ts`, `messages/messages.service.ts`
**Impact**: When `chatId` query param is omitted, `findAll(undefined)` returns EVERY message from EVERY user's EVERY chat. Any authenticated user can call `GET /messages` and dump the whole message table.

**Fix**:
- Make `chatId` required (throw `BadRequestException` if missing)
- Add `take` limit with upper bound (e.g., max 100)
- Fix `throw new Error(...)` → `throw new ForbiddenException(...)` (currently returns 500 + stack trace)

| Status | Owner | ETA |
|--------|-------|-----|
| ⬜ | — | — |

---

### 1.7 Messages — Update Allows Role/Chat/User Reassignment

**Files**: `messages/messages.service.ts`, `messages/dto/update-message.dto.ts`
**Impact**: `UpdateMessageDto` inherits `chat_id`, `user_id`, `role` from `CreateMessageDto`. The service spreads `...updateMessageDto` directly into Prisma. Attacker can move messages between chats, change the author, or inject `system` role messages.

**Fix**:
- Create a dedicated `UpdateMessageDto` that only allows `content`
- In the service `update()`, explicitly set only `content` and `is_edited`

| Status | Owner | ETA |
|--------|-------|-----|
| ⬜ | — | — |

---

### 1.8 Billing — Free Tier Escalation to Any Plan

**Files**: `billing/billing.controller.ts`, `billing/billing.service.ts`
**Impact**: `POST /billing/subscription` lets any authenticated user set `plan_name: "enterprise"` and `subscription_status: "active"` directly in the DB without going through Stripe. Also `POST /billing/invoices/test` is a dev endpoint with no environment guard.

**Fix**:
- Remove `POST /billing/subscription` entirely (subscriptions should only be mutated via Stripe webhooks)
- Gate `POST /billing/invoices/test` behind `NODE_ENV === 'development'` or remove
- Add whitelist to `PATCH /me/billing` in users controller (or remove — billing should be webhook-only)

| Status | Owner | ETA |
|--------|-------|-----|
| ⬜ | — | — |

---

### 1.9 `PATCH /me/preferences` and `PATCH /me/billing` — Arbitrary Prisma Column Injection

**Files**: `users/users.controller.ts`, `users/users.service.ts`
**Impact**: Both endpoints accept `@Body() data: any` and pass directly to Prisma `upsert`. Attacker can set any column — `id`, `user_id`, `stripe_customer_id`, etc.

**Fix**: Add field whitelists in the controller (same pattern as the existing `PATCH /me` and `PATCH /me/security` fixes), or use typed DTOs.

| Status | Owner | ETA |
|--------|-------|-----|
| ⬜ | — | — |

---

### 1.10 API Key Prefixes Logged to Stdout

**Files**: `main.ts` lines 43–51
**Impact**: First 7 chars of `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` logged on every boot. Visible in Railway/CloudWatch/Datadog logs.

**Fix**: Log only `✓ Configured` / `✗ Not configured` — never any portion of the key.

| Status | Owner | ETA |
|--------|-------|-----|
| ⬜ | — | — |

---

### 1.11 Yjs Module — Hardcoded JWT Secret Fallback

**Files**: `yjs/yjs.module.ts` line 11
**Impact**: `secret: process.env.JWT_SECRET || 'your-secret-key'` — same critical vulnerability as auth.module.ts. If JWT_SECRET is missing, WebSocket auth uses a known secret.

**Fix**: Use `JwtModule.registerAsync` with `ConfigService` (same pattern as the auth module fix).

| Status | Owner | ETA |
|--------|-------|-----|
| ⬜ | — | — |

---

### 1.12 Yjs WebSocket Adapter — No Room Access Control

**Files**: `yjs/yjs-websocket.adapter.ts`
**Impact**: After JWT verification, the user joins whatever room they request with no authorization. Any authenticated user can read/write any chat/project/PDF Yjs document.

**Fix**: Port the `verifyRoomAccess()` logic from `yjs.gateway.ts` into the adapter, or remove the adapter if it's a legacy duplicate.

| Status | Owner | ETA |
|--------|-------|-----|
| ⬜ | — | — |

---

## Phase 2 — High Priority / Should Fix Before Beta 🟠

| # | Area | Issue | Fix | Status |
|---|------|-------|-----|--------|
| 2.1 | `main.ts` | No Helmet middleware — missing HSTS, CSP, X-Frame-Options, X-Content-Type-Options | `npm i helmet` + `app.use(helmet())` | ⬜ |
| 2.2 | `main.ts` / `app.module.ts` | No global rate limiting | Install `@nestjs/throttler`, configure `ThrottlerModule.forRoot()`, add `APP_GUARD` | ⬜ |
| 2.3 | Panels controller | `PATCH :id/content`, `GET :id/versions`, `POST :id/restore/:versionId` — NO `verifyUserAccess` | Add access checks to these 3 endpoints | ⬜ |
| 2.4 | Panels service | `update()` spreads DTO directly — can overwrite `chat_id`, `created_by` | Explicit field assignment instead of spread | ⬜ |
| 2.5 | Projects service | `update()` spreads DTO directly — `created_by` overwrite = ownership hijack | Strip `created_by` from update path, or use explicit fields | ⬜ |
| 2.6 | PDF controller | All GET endpoints have no per-user authorization (IDOR) | Add `verifyUserAccess` checks via chat membership | ⬜ |
| 2.7 | DOI service | SSRF — `downloadPDF` fetches arbitrary URLs from Unpaywall | Validate URLs against public IP ranges; block RFC 1918, link-local, metadata endpoints | ⬜ |
| 2.8 | DOI service | S3 key missing `userId` — breaks path-based access control | Add `userId` to S3 key path (match arxiv pattern) | ⬜ |
| 2.9 | AI controller | Prompt injection — raw PDF text injected as `user` role | Use `system` role with XML fencing for untrusted document content | ⬜ |
| 2.10 | Yjs WebSocket | No `maxPayload` — unbounded message size (DoS) | Set `maxPayload: 1048576` (1 MB) on both WebSocket servers | ⬜ |
| 2.11 | Yjs WebSocket | Presence `userId` from client message, not JWT — spoofable | Use server-side `client.userId` from JWT for all presence data | ⬜ |
| 2.12 | Yjs Gateway | CORS `origin: '*'` with `credentials: true` | Lock to actual frontend domain(s) | ⬜ |
| 2.13 | Collab email | HTML injection in email templates (XSS in email clients) | HTML-escape all interpolated values with `he.encode()` or equivalent | ⬜ |
| 2.14 | DTO spread pattern | `UpdateChatDto`, `UpdateProjectDto`, `UpdatePanelDto` all inherit `created_by` | Remove `created_by` from update DTOs or use explicit field assignment in services | ⬜ |
| 2.15 | Billing controller | `successUrl`/`cancelUrl`/`returnUrl` — open redirect via Stripe | Validate URLs against domain allowlist | ⬜ |
| 2.16 | OTP service | In-memory rate limiting / brute-force maps (per-process only, reset on restart) | Move to Redis or DB-backed rate limiting (can defer to post-beta if single-instance) | ⬜ |

---

## Phase 3 — Medium Priority / During Beta 🟡

| # | Area | Issue | Fix | Status |
|---|------|-------|-----|--------|
| 3.1 | Auth | User/email enumeration on login and registration endpoints | Return consistent messages regardless of account existence | ⬜ |
| 3.2 | Auth | `checkUsername` is an unauthenticated username oracle | Add rate limiting, consider CAPTCHA | ⬜ |
| 3.3 | Auth | Registration TOCTOU between uniqueness check and `user.create` | Handle Prisma `P2002` unique constraint error gracefully | ⬜ |
| 3.4 | Auth | No limit on concurrent sessions per user | Enforce max session count (e.g., 10), revoke oldest | ⬜ |
| 3.5 | Auth | OTP stored in plaintext in database | Hash OTP with SHA-256 before storage | ⬜ |
| 3.6 | Auth | Brute-force lockout reset when new OTP is sent | Decouple lockout state from OTP generation | ⬜ |
| 3.7 | Auth module | No `signOptions.algorithm` specified (algorithm confusion risk) | Add `signOptions: { algorithm: 'HS256' }` | ⬜ |
| 3.8 | Auth module | No default `expiresIn` in module config (tokens could be eternal) | Add `signOptions: { expiresIn: '15m' }` as safety net | ⬜ |
| 3.9 | 2FA | `TwoFactorService` exists but is never integrated into login flow | Wire 2FA into `verifyLogin` path, or remove dead code | ⬜ |
| 3.10 | 2FA | `verifyBackupCode` uses `Array.includes()` — not timing-safe | Use `crypto.timingSafeEqual` for each comparison | ⬜ |
| 3.11 | 2FA | TOTP `window: 2` is overly generous (±60 sec) | Reduce to `window: 1` (±30 sec) | ⬜ |
| 3.12 | JWT strategy | No validation of `payload.sub` UUID format | Validate UUID format before DB lookup | ⬜ |
| 3.13 | JWT guard | Default error messages leak internal details | Override `handleRequest` to return generic 401 | ⬜ |
| 3.14 | Messages | `role` field allows `system`/`assistant` from user input | Hardcode role to `'user'` server-side for user-created messages | ⬜ |
| 3.15 | CORS | `origin: true` when `NODE_ENV` is not `'production'` | Default to restrictive; only allow `localhost` in dev | ⬜ |
| 3.16 | Storage | No file-type allowlist for S3 uploads | Add MIME type validation against allowlist | ⬜ |
| 3.17 | ArXiv | `arxivId` not format-validated — URL manipulation | Add `@Matches(/^\d{4}\.\d{4,5}(v\d+)?$/)` | ⬜ |
| 3.18 | Invite service | TOCTOU race — invite can be accepted twice concurrently | Use `updateMany` with `WHERE status = 'pending'` atomically | ⬜ |
| 3.19 | Internal HMAC | Request body not included in signature | Hash body and include in signed message | ⬜ |
| 3.20 | Yjs adapter | Memory leak — doc `update` listeners never removed on disconnect | Store listener ref and call `doc.off('update', listener)` on close | ⬜ |
| 3.21 | Yjs adapter | Double broadcast when `exclude === null` | Fix loop logic — only iterate once | ⬜ |
| 3.22 | Yjs gateway | Stale `userId` closure on doc `update` listener | Move persistence to a different pattern that doesn't capture connection-specific state | ⬜ |
| 3.23 | Yjs both | JWT token passed in WebSocket URL query string (appears in logs) | Consider using subprotocol-based auth or first-message auth | ⬜ |
| 3.24 | Stripe | No webhook idempotency check — duplicate event processing | Track processed `event.id`s in DB | ⬜ |
| 3.25 | Stripe | `getPlanFromPrice` has `undefined` key bug when env vars missing | Filter out undefined keys from price map | ⬜ |
| 3.26 | Stripe | Webhook errors leak internal Stripe error messages | Return generic "Invalid signature" message | ⬜ |
| 3.27 | Projects | `verifyUserAccess` doesn't filter by member `status: 'active'` | Add status filter to membership query | ⬜ |
| 3.28 | All DTOs | Missing `@MaxLength` on string fields (title, content, username, etc.) | Add length constraints to all string DTO fields | ⬜ |
| 3.29 | All DTOs | Missing `@Transform` for input normalization (email lowercase, trim) | Add `@Transform(({ value }) => value?.trim().toLowerCase())` to email fields | ⬜ |
| 3.30 | Streaming | AI streaming response missing `X-Content-Type-Options: nosniff`, error messages leak | Add security headers, sanitize error messages | ⬜ |

---

## Phase 4 — Low Priority / Post-Beta 🟢

| # | Area | Issue | Fix | Status |
|---|------|-------|-----|--------|
| 4.1 | Auth | Refresh token is a signed JWT (leaks user metadata) | Switch to opaque `crypto.randomBytes(32)` tokens | ⬜ |
| 4.2 | Auth | Same JWT key for access and refresh tokens | Use separate signing keys or opaque refresh tokens | ⬜ |
| 4.3 | Auth | `generateTokens` accepts `user: any` — no type safety | Type to Prisma `User` model or strict interface | ⬜ |
| 4.4 | Auth | Logout doesn't invalidate access token (lives for 15 min) | Consider short-lived token blacklist or reduce TTL further | ⬜ |
| 4.5 | Auth | `extractIp` trusts `x-forwarded-for` without proxy config | Configure `app.set('trust proxy', ...)` in Express | ⬜ |
| 4.6 | Auth | `CurrentUser` decorator allows arbitrary property access | Allowlist accessible properties | ⬜ |
| 4.7 | JWT | PII (email, username) in JWT payload | JWT payload should contain only `sub`; look up rest from DB | ⬜ |
| 4.8 | 2FA | Backup codes only 32 bits of entropy | Increase to `crypto.randomBytes(8)` for 64-bit codes | ⬜ |
| 4.9 | JWT strategy | DB lookup on every authenticated request (latency) | Consider caching with 60-second TTL | ⬜ |
| 4.10 | Users | `findByEmailFull` / `findByUsernameFull` return all columns | Add `select` clause or remove if unused | ⬜ |
| 4.11 | Files | Entire module is stub code — no real CRUD | Implement properly or remove | ⬜ |
| 4.12 | Invoice | Invoice number generation is racy (concurrent duplicates) | Use DB sequence or atomic increment | ⬜ |
| 4.13 | ArXiv | Regex-based XML parsing (fragile) | Use proper XML parser | ⬜ |
| 4.14 | Temp files | Predictable filenames in shared temp directory | Use `crypto.randomBytes` for temp file names | ⬜ |
| 4.15 | Quota | TOCTOU race in quota enforcement | Use transaction or atomic compare-and-swap | ⬜ |
| 4.16 | Audit | Silent audit log failures — events lost if DB is down | Emit structured alerts to monitoring service | ⬜ |
| 4.17 | Projects | `findAll()` unrestricted method exists in service | Remove or restrict to admin | ⬜ |
| 4.18 | Projects | `remove()` is hard delete, no recovery | Use soft-delete with trash | ⬜ |
| 4.19 | Swagger | No OpenAPI decorators on any controller | Add `@ApiTags`, `@ApiResponse`, `@ApiBody` for API governance | ⬜ |
| 4.20 | Role-based auth | No role/permission guards — only auth checks, never authz | Build `RolesGuard` infrastructure | ⬜ |
| 4.21 | Frontend | Tokens in JS-accessible cookies (no `httpOnly`) | Move token management to server-side `Set-Cookie` headers | ⬜ |
| 4.22 | Yjs persistence | `updateCounts` map grows unbounded (memory leak) | Clean up entries when rooms are destroyed | ⬜ |

---

## Database Migration Plan

Since we are still in dev mode with a practically empty database:

```bash
cd api
npx prisma db push --force-reset
npx prisma generate
```

This resets the database schema to match the current Prisma schema (including `AuditLog`, `RefreshToken.session_id`, and all indexes) without creating migration files.

> ⚠️ **All existing users will need to re-login** after deployment because:
> 1. Refresh tokens are now stored as SHA-256 hashes (old plaintext tokens won't match)
> 2. Token expiry has changed (15 min access vs previous 7 days)
> 3. This is expected and desirable — it forces a clean security slate

---

## Quick Reference: What To Do Right Now

**Before beta launch, complete Phase 1 (items 1.1–1.12) in this order:**

1. **1.1** — `ValidationPipe` (one line, activates all DTO validation across entire API)
2. **1.2** — `chat-participants` auth guard (completely open right now)
3. **1.3** — `project-members` auth guard (completely open right now)
4. **1.4** — AI controller auth guard (burning API credits right now)
5. **1.11** — Yjs module JWT fallback (same critical vuln we already fixed elsewhere)
6. **1.12** — Yjs WebSocket adapter room access control
7. **1.5** — Chats IDOR fixes (add `verifyUserAccess` calls)
8. **1.6** — Messages dump fix (require `chatId`, add limits)
9. **1.7** — Messages update DTO fix (restrict to `content` only)
10. **1.8** — Billing privilege escalation (remove/restrict endpoints)
11. **1.9** — Preferences/billing arbitrary column injection
12. **1.10** — API key logging removal

**Then do Phase 2 (2.1–2.16) as time allows before launch.**

---

## Architecture Notes for Future Development

### Security Patterns to Follow When Adding New Modules

1. **Always add `@UseGuards(JwtAuthGuard)` at the controller class level**
2. **Never trust identity from request body/query** — always use `req.user.id` from JWT
3. **Always call `verifyUserAccess()` on any endpoint that takes a resource ID**
4. **Never spread DTOs directly into Prisma** — use explicit field assignment
5. **Always add `class-validator` decorators to DTOs** — they work because `ValidationPipe` is now global
6. **Add `@MaxLength` to every string field** in DTOs
7. **Remove `created_by` from Update DTOs** — it should never be changeable via API
8. **Log audit events** for auth, security, and data-mutation operations using `AuditLogService`
9. **Never log secrets** — not even partial API keys, tokens, or OTPs
10. **Use `ForbiddenException` / `UnauthorizedException`** instead of `throw new Error()` — the latter returns 500 with stack traces

### Token Lifecycle (After Fixes)

```
Registration/Login → OTP verified (single-use, deleted) →
  generateTokens() →
    Access token (JWT, 15 min TTL) — stateless, verified by signature
    Refresh token (JWT, 7 day TTL) — SHA-256 hashed, stored in DB, linked to session
  createOrUpdateSession() →
    UserSession created/updated, linked to refresh token via session_id
```

```
Token refresh → atomic $transaction: find token hash → revoke → generate new pair
Logout → revoke token hash → delete linked session
Delete session → revoke all linked tokens → delete session record
```
