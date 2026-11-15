import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { isRootAdmin } from '../common/root-admin.guard';

/** The platform setting that holds who may sign up and sign in. */
export const ACCESS_SETTING = 'sign_up_access';

/** Until launch only these domains may sign up and sign in. 'axeom.org' is the domain the product had before it was renamed to Axya; it stays so accounts registered there can still sign in. */
export const DEFAULT_ALLOWED_DOMAINS = ['axya.org', 'axeom.org'];

export type AccessMode = 'restricted' | 'open';

export interface AccessPolicy {
  /** restricted: only addresses at `domains`. open: any address. */
  mode: AccessMode;
  domains: string[];
  /** False while nothing is stored and the defaults apply. */
  stored: boolean;
  updated_at: Date | null;
  updated_by: string | null;
}

/** How long a read of the setting is reused, so a burst of sign-ins is not a query each. A change made on this server clears it at once. */
const CACHE_MS = 10_000;
const MAX_DOMAINS = 200;
const DOMAIN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** A list as it would be stored: lower case, without a leading @ or spaces, without repeats, in the order given. Throws with a sentence naming the first entry that is not a domain. */
export function cleanDomains(input: unknown): string[] {
  if (!Array.isArray(input))
    throw new BadRequestException('Send the domains as a list.');
  if (input.length > MAX_DOMAINS)
    throw new BadRequestException(
      `Keep the list to ${MAX_DOMAINS} domains or fewer.`,
    );
  const out: string[] = [];
  for (const raw of input) {
    const domain =
      typeof raw === 'string'
        ? raw.trim().toLowerCase().replace(/^@+/, '')
        : '';
    if (!DOMAIN.test(domain))
      throw new BadRequestException(
        `"${String(raw).slice(0, 80)}" is not a domain. Write it like axya.org.`,
      );
    if (!out.includes(domain)) out.push(domain);
  }
  return out;
}

/**
 * Who may sign up and sign in, as the root administrator set it in the panel (the `sign_up_access` row of platform_settings): only addresses at a list of domains, or anyone. Without a stored row the default list applies, which is what the code allowed before this was a setting. The administrator's own address (ADMIN_EMAIL) is always allowed, so no change here can lock the panel out.
 */
@Injectable()
export class AccessPolicyService {
  private cache: { at: number; policy: AccessPolicy } | null = null;
  /** The clock, replaced in tests. */
  now: () => number = () => Date.now();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async policy(): Promise<AccessPolicy> {
    if (this.cache && this.now() - this.cache.at < CACHE_MS)
      return this.cache.policy;
    const row = await this.prisma.platformSetting.findUnique({
      where: { key: ACCESS_SETTING },
    });
    const value = (row?.value ?? null) as {
      mode?: unknown;
      domains?: unknown;
    } | null;
    let domains = DEFAULT_ALLOWED_DOMAINS;
    try {
      if (value && Array.isArray(value.domains))
        domains = cleanDomains(value.domains);
    } catch {
      domains = DEFAULT_ALLOWED_DOMAINS;
    }
    const policy: AccessPolicy = {
      mode: value?.mode === 'open' ? 'open' : 'restricted',
      domains,
      stored: !!row,
      updated_at: row?.updated_at ?? null,
      updated_by: row?.updated_by ?? null,
    };
    this.cache = { at: this.now(), policy };
    return policy;
  }

  /** Refuses an address the policy does not let in, with the sentence the sign-in and sign-up forms show. */
  async assertAllowed(email: string): Promise<void> {
    if (isRootAdmin(email, this.config.get<string>('ADMIN_EMAIL'))) return;
    const policy = await this.policy();
    if (policy.mode === 'open') return;
    const domain = email.split('@').pop()?.trim().toLowerCase();
    if (!domain || !email.includes('@') || !policy.domains.includes(domain)) {
      throw new BadRequestException(
        policy.domains.length
          ? `Access is currently restricted to @${policy.domains.join(', @')} email addresses.`
          : 'Sign-up is closed right now.',
      );
    }
  }

  /** Stores a new policy. The caller has checked who may. */
  async set(
    mode: AccessMode,
    domainsInput: unknown,
    actorId: string,
  ): Promise<AccessPolicy> {
    if (mode !== 'open' && mode !== 'restricted')
      throw new BadRequestException(
        'Choose either a list of domains or open to everyone.',
      );
    const domains = cleanDomains(domainsInput ?? []);
    if (mode === 'restricted' && domains.length === 0)
      throw new BadRequestException(
        'Add at least one domain, or choose open to everyone.',
      );
    await this.prisma.platformSetting.upsert({
      where: { key: ACCESS_SETTING },
      create: {
        key: ACCESS_SETTING,
        value: { mode, domains },
        updated_by: actorId,
      },
      update: { value: { mode, domains }, updated_by: actorId },
    });
    this.cache = null;
    return this.policy();
  }
}
