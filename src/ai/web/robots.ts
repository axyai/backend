/**
 * A site's robots file (RFC 9309), read and applied for Axya's page reader. The reader names itself `Axya` (its User-Agent is `Axya/1.0`): a group that names Axya applies when the file has one, otherwise the group for every agent (`*`). Within the group the longest matching rule wins, Allow over Disallow when they are as long; `*` matches any run of characters and a final `$` anchors the end. A file that is missing (any 4xx) allows everything; one that cannot be read (5xx, a refused or failed connection) disallows everything, as the standard asks, so a site that is down is never read around its rules.
 */

/** The product token the reader looks for in a robots file. */
export const ROBOTS_AGENT = 'axya';

export interface RobotsRule {
  allow: boolean;
  pattern: string;
}

export interface Robots {
  /** Rules of the group that applies to Axya, or null when the file was unavailable (everything disallowed). */
  rules: RobotsRule[] | null;
  /** The Crawl-delay the group asks for, in seconds, capped; null when it asks for none. */
  delaySeconds: number | null;
}

/** The longest crawl delay honoured; a site asking for more is read no more often than this. */
export const MAX_CRAWL_DELAY_S = 30;

export const ALLOW_ALL: Robots = { rules: [], delaySeconds: null };
export const DISALLOW_ALL: Robots = { rules: null, delaySeconds: null };

/** The groups of a robots file, each with the agents it names and its rules. Lines it does not know are skipped. */
export function parseRobots(text: string, agent = ROBOTS_AGENT): Robots {
  const groups: {
    agents: string[];
    rules: RobotsRule[];
    delay: number | null;
  }[] = [];
  let current: (typeof groups)[number] | null = null;
  let collectingAgents = false;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === 'user-agent') {
      if (!collectingAgents || !current) {
        current = { agents: [], rules: [], delay: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      collectingAgents = true;
      continue;
    }
    collectingAgents = false;
    if (!current) continue;
    if (field === 'allow' || field === 'disallow') {
      // An empty Disallow allows everything; it adds no rule.
      if (!value) continue;
      current.rules.push({ allow: field === 'allow', pattern: value });
    } else if (field === 'crawl-delay') {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0)
        current.delay = Math.min(seconds, MAX_CRAWL_DELAY_S);
    }
  }
  const named = groups.filter((group) =>
    group.agents.some((name) => {
      const token = name.replace(/\/.*$/, '');
      return token !== '*' && token.length > 0 && agent.startsWith(token);
    }),
  );
  const chosen = named.length
    ? named
    : groups.filter((group) => group.agents.includes('*'));
  return {
    rules: chosen.flatMap((group) => group.rules),
    delaySeconds: chosen.reduce<number | null>(
      (most, group) =>
        group.delay === null ? most : Math.max(most ?? 0, group.delay),
      null,
    ),
  };
}

/** How a pattern matches a path: the length of the pattern when it does, -1 when not. */
function matchLength(pattern: string, path: string): number {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const parts = body.split('*');
  let at = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i === 0) {
      if (!path.startsWith(part)) return -1;
      at = part.length;
      continue;
    }
    const found = path.indexOf(part, at);
    if (found < 0) return -1;
    at = found + part.length;
  }
  if (anchored) {
    // The last part must end the path; try the last place it occurs.
    const last = parts[parts.length - 1];
    if (parts.length === 1) return path === body ? pattern.length : -1;
    if (!path.endsWith(last)) return -1;
  }
  return pattern.length;
}

/** Normalises the percent-encoding of a path so `/a%7eb` and `/a~b` compare alike. */
function normalisePath(path: string): string {
  return path.replace(/%([0-9a-f]{2})/gi, (whole, hex: string) => {
    const char = String.fromCharCode(parseInt(hex, 16));
    return /[A-Za-z0-9\-._~]/.test(char) ? char : `%${hex.toUpperCase()}`;
  });
}

/** Whether the robots file lets Axya read this path (with its query). /robots.txt itself is always allowed. */
export function robotsAllow(robots: Robots, pathAndQuery: string): boolean {
  if (pathAndQuery === '/robots.txt') return true;
  if (robots.rules === null) return false;
  const path = normalisePath(pathAndQuery || '/');
  let best: { length: number; allow: boolean } | null = null;
  for (const rule of robots.rules) {
    const length = matchLength(normalisePath(rule.pattern), path);
    if (length < 0) continue;
    if (
      !best ||
      length > best.length ||
      (length === best.length && rule.allow && !best.allow)
    )
      best = { length, allow: rule.allow };
  }
  return best ? best.allow : true;
}
