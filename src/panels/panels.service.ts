import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { LIVE_PANEL } from '../common/access/trash';
import {
  applyPatch,
  compare as jsonCompare,
  type Operation,
} from 'fast-json-patch';
import { PrismaService } from '../prisma/prisma.service';
import { PANEL_NOT_FOUND } from '../common/access/chat-access';
import {
  checkContent,
  CONTENT_VERSION,
  panelKind,
  panelLanguage,
  panelText,
  type PanelContent,
  type PanelKind,
} from './panel-content';
import {
  MAX_VERSIONS,
  saveTarget,
  sharedSaveTarget,
  versionsToPrune,
} from './version-rule';

/** How many panels one chat may hold, so a runaway client cannot fill a chat. */
export const MAX_PANELS_PER_CHAT = 50;

const PERSON = {
  select: { id: true, username: true, full_name: true, avatar_url: true },
} as const;

const VERSION_META = {
  id: true,
  version_number: true,
  created_at: true,
  created_by: true,
  is_current: true,
  is_diff: true,
  parent_version_id: true,
  contributors: true,
} as const;

/** Everyone whose change is in a version, the person it is credited to first, each once. */
export function contributorsOf(
  credited: string | null,
  ...groups: (readonly (string | null | undefined)[] | null | undefined)[]
): string[] {
  const out: string[] = [];
  for (const id of [credited, ...groups.flatMap((group) => group ?? [])])
    if (id && !out.includes(id)) out.push(id);
  return out;
}

/** What the person asking may do with a panel, from their access to its chat. */
export interface PanelRights {
  userId: string;
  canEdit: boolean;
  isChatOwner: boolean;
}

/** The empty content of a new panel of each kind, when its creator sends none. */
export function emptyContent(kind: PanelKind): PanelContent {
  const base = { format: `axya.${kind}`, version: CONTENT_VERSION };
  switch (kind) {
    case 'note':
      return {
        ...base,
        doc: { type: 'doc', content: [{ type: 'paragraph' }] },
      };
    case 'graph':
      return {
        ...base,
        view: { xmin: -10, xmax: 10, ymin: -7, ymax: 7 },
        items: [],
      };
    case 'whiteboard':
      return { ...base, pages: [] };
    case 'code':
      return { ...base, language: 'python', source: '' };
  }
}

/** A version's revision: changes with every save into it, so a browser can tell whether what it last read is still the newest. */
const revisionOf = (version: { id: string; created_at: Date }) =>
  `${version.id}:${version.created_at.getTime()}`;

type VersionRow = {
  id: string;
  panel_id: string;
  version_number: number;
  content: string;
  is_diff: boolean;
};

@Injectable()
export class PanelsService {
  private readonly logger = new Logger(PanelsService.name);

  constructor(private prisma: PrismaService) {}

  /* ---------- Reading ---------- */

  /** A panel as lists and the pane read it: who made it and changed it last, its newest version, and what the asker may do. */
  private summary(
    panel: {
      id: string;
      chat_id: string;
      type: string;
      title: string;
      created_at: Date;
      created_by: string | null;
      last_modified_at: Date;
      last_modified_by: string;
      creator?: unknown;
      last_modifier?: unknown;
      versions?: {
        id: string;
        version_number: number;
        created_at: Date;
        created_by: string | null;
        is_current: boolean;
      }[];
    },
    rights: PanelRights,
  ) {
    const newest = panel.versions?.[0];
    return {
      id: panel.id,
      chat_id: panel.chat_id,
      type: panel.type,
      kind: panelKind(panel.type),
      title: panel.title,
      created_at: panel.created_at,
      created_by: panel.created_by,
      creator: panel.creator ?? null,
      last_modified_at: panel.last_modified_at,
      last_modified_by: panel.last_modified_by,
      last_modifier: panel.last_modifier ?? null,
      current_version_id: newest?.id ?? null,
      version_number: newest?.version_number ?? 0,
      /** Whether the newest version still takes saves in place; false once it is sealed. */
      version_open: newest?.is_current ?? false,
      saved_at: newest?.created_at ?? panel.last_modified_at,
      revision: newest ? revisionOf(newest) : null,
      can_edit: rights.canEdit,
      can_delete:
        rights.canEdit &&
        (panel.created_by === rights.userId || rights.isChatOwner),
    };
  }

  private newestVersion = {
    orderBy: { version_number: 'desc' },
    take: 1,
    select: {
      id: true,
      version_number: true,
      created_at: true,
      created_by: true,
      is_current: true,
    },
  } as const;

  /** The chat's panels, oldest first (the order they were put on the desk), without their content. */
  async findAllByChat(chatId: string, rights: PanelRights) {
    const panels = await this.prisma.panel.findMany({
      where: { chat_id: chatId, ...LIVE_PANEL },
      include: {
        versions: this.newestVersion,
        creator: PERSON,
        last_modifier: PERSON,
      },
      orderBy: { created_at: 'asc' },
    });
    return (panels ?? []).map((panel) => this.summary(panel, rights));
  }

  /** One panel with its current content. A deleted panel is not found. */
  async findOne(id: string, rights: PanelRights) {
    // trash: refuses below a panel whose is_active is false (kept equal to deleted_at IS NULL).
    const panel = await this.prisma.panel.findUnique({
      where: { id },
      include: {
        versions: this.newestVersion,
        creator: PERSON,
        last_modifier: PERSON,
      },
    });
    if (!panel || panel.is_active === false)
      throw new NotFoundException(PANEL_NOT_FOUND);
    const newest = panel.versions[0];
    const content = newest ? await this.contentOf(newest.id) : null;
    return {
      ...this.summary(panel, rights),
      current_content: content ?? emptyContent(panelKind(panel.type)),
    };
  }

  /** A stored version's content: its JSON, or for an older diff-stored version, rebuilt from the nearest full version before it. */
  private async contentOf(versionId: string): Promise<PanelContent | null> {
    const version = await this.prisma.panelVersion.findUnique({
      where: { id: versionId },
      select: {
        id: true,
        panel_id: true,
        version_number: true,
        content: true,
        is_diff: true,
      },
    });
    if (!version) return null;
    return this.materialize(version);
  }

  private async materialize(version: VersionRow): Promise<PanelContent> {
    if (!version.is_diff) return JSON.parse(version.content) as PanelContent;
    // Older panels stored most versions as JSON patches on the version before. The chain starts at the newest full version at or before this one; every diff after it, in order, is applied.
    const chain = await this.prisma.panelVersion.findMany({
      where: {
        panel_id: version.panel_id,
        version_number: { lte: version.version_number },
      },
      orderBy: { version_number: 'desc' },
      select: { version_number: true, content: true, is_diff: true },
    });
    const base = chain.findIndex((entry) => !entry.is_diff);
    if (base < 0)
      throw new NotFoundException(
        'This version of the panel could not be rebuilt because its earlier versions are missing.',
      );
    let content = JSON.parse(chain[base].content) as PanelContent;
    for (const entry of chain.slice(0, base).reverse()) {
      for (const operation of JSON.parse(entry.content) as Operation[]) {
        try {
          content = applyPatch(content, [operation], false, false).newDocument;
        } catch {
          this.logger.warn(
            `Skipped a patch step of version ${entry.version_number} that no longer applies.`,
          );
        }
      }
    }
    return content;
  }

  /* ---------- Writing ---------- */

  async create(
    userId: string,
    dto: { chat_id: string; type: string; title: string; content?: unknown },
    rights: PanelRights,
  ) {
    const kind = panelKind(dto.type);
    const count = await this.prisma.panel.count({
      where: { chat_id: dto.chat_id, ...LIVE_PANEL },
    });
    if ((count ?? 0) >= MAX_PANELS_PER_CHAT)
      throw new BadRequestException(
        `A chat holds at most ${MAX_PANELS_PER_CHAT} panels. Delete one to make room.`,
      );
    const given = dto.content !== undefined;
    const stored = checkContent(
      dto.type,
      given ? dto.content : emptyContent(kind),
    );
    const panel = await this.prisma.$transaction(async (tx) => {
      const row = await tx.panel.create({
        data: {
          chat_id: dto.chat_id,
          type: dto.type,
          title: dto.title,
          created_by: userId,
          last_modified_by: userId,
        },
      });
      // A panel made from something (an answer's plot, a code block) keeps that original as a sealed first version; an empty one is open for its first edits.
      await tx.panelVersion.create({
        data: {
          panel_id: row.id,
          content: stored,
          version_number: 1,
          created_by: userId,
          contributors: [userId],
          is_original: true,
          is_current: !given,
        },
      });
      return row;
    });
    return this.findOne(panel.id, rights);
  }

  async rename(id: string, title: string) {
    // trash: renamed after the route's assertPanelAccess, which refuses a panel in the trash.
    await this.prisma.panel.update({ where: { id }, data: { title } });
    return { id, title };
  }

  /** Saves a panel's content under the version rule (version-rule.ts). `base` is the revision the browser last read: when someone else has saved since, the save is refused with the newest content so nothing of theirs is written over unseen. `shared` is the server saving a note's live document (yjs/live-docs.service.ts): no base, and the shared rule for when a version starts. */
  async saveContent(
    panel: { id: string; type: string },
    userId: string,
    content: unknown,
    options: {
      checkpoint?: boolean;
      base?: string | null;
      shared?: boolean;
      /** For a shared save: whoever changed the note last, when that is not the person a new version is credited to. */
      lastModifiedBy?: string;
      /** For a shared save: everyone who typed into the document since the last save, kept on the version with the person it is credited to. */
      contributors?: readonly string[];
    } = {},
  ) {
    const stored = checkContent(panel.type, content);
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      // One save at a time per panel: two saves that read the same newest version would both number theirs after it.
      await tx.$queryRaw`SELECT "id" FROM "panels" WHERE "id" = ${panel.id} FOR UPDATE`;
      const newest = await tx.panelVersion.findFirst({
        where: { panel_id: panel.id },
        orderBy: { version_number: 'desc' },
        select: { ...VERSION_META, content: true },
      });
      if (
        !options.shared &&
        options.base &&
        newest &&
        revisionOf(newest) !== options.base &&
        newest.created_by !== userId
      ) {
        const author = newest.created_by
          ? await tx.user.findUnique({
              where: { id: newest.created_by },
              select: { full_name: true, username: true },
            })
          : null;
        throw new ConflictException({
          message: `${author?.full_name || author?.username || 'Someone'} saved this panel while you were editing it. Your changes are kept here; choose whether to save them as a new version or to take theirs.`,
          code: 'conflict',
          revision: revisionOf(newest),
          version_number: newest.version_number,
        });
      }
      if (newest && !newest.is_diff && newest.content === stored) {
        const sealed = Boolean(options.checkpoint && newest.is_current);
        if (sealed)
          await tx.panelVersion.update({
            where: { id: newest.id },
            data: { is_current: false },
          });
        return {
          panel_id: panel.id,
          version_id: newest.id,
          version_number: newest.version_number,
          revision: revisionOf(newest),
          saved_at: newest.created_at,
          created: false,
          unchanged: true,
          version_open: newest.is_current && !sealed,
        };
      }
      const target = options.shared
        ? sharedSaveTarget(newest, now)
        : saveTarget(newest, userId, now);
      const open = !options.checkpoint;
      let saved: { id: string; version_number: number; created_at: Date };
      if (target === 'in-place' && newest) {
        saved = await tx.panelVersion.update({
          where: { id: newest.id },
          data: {
            content: stored,
            is_diff: false,
            created_at: now,
            is_current: open,
            contributors: contributorsOf(
              newest.created_by,
              newest.contributors,
              [userId],
              options.contributors,
            ),
          },
          select: { id: true, version_number: true, created_at: true },
        });
      } else {
        await tx.panelVersion.updateMany({
          where: { panel_id: panel.id, is_current: true },
          data: { is_current: false },
        });
        saved = await tx.panelVersion.create({
          data: {
            panel_id: panel.id,
            content: stored,
            version_number: (newest?.version_number ?? 0) + 1,
            created_by: userId,
            contributors: contributorsOf(userId, options.contributors),
            created_at: now,
            is_current: open,
            parent_version_id: newest?.id ?? null,
          },
          select: { id: true, version_number: true, created_at: true },
        });
      }
      // trash: saved after the route's assertPanelAccess.
      await tx.panel.update({
        where: { id: panel.id },
        data: {
          last_modified_at: now,
          last_modified_by: options.lastModifiedBy ?? userId,
        },
      });
      if (target === 'new') await this.prune(tx, panel.id);
      return {
        panel_id: panel.id,
        version_id: saved.id,
        version_number: saved.version_number,
        revision: revisionOf(saved),
        saved_at: saved.created_at,
        created: target === 'new',
        unchanged: false,
        version_open: open,
      };
    });
  }

  /** Seals the panel's open version, if any, so it never changes again; returns the newest version, or null for a panel with none. */
  async seal(panelId: string) {
    await this.prisma.panelVersion.updateMany({
      where: { panel_id: panelId, is_current: true },
      data: { is_current: false },
    });
    return this.prisma.panelVersion.findFirst({
      where: { panel_id: panelId },
      orderBy: { version_number: 'desc' },
      select: { id: true, version_number: true },
    });
  }

  /** Keeps at most MAX_VERSIONS, never deleting one a question points at. Older diff-stored versions are written out in full first, so none of the kept ones depends on a deleted one. */
  private async prune(
    tx: Pick<PrismaService, 'panelVersion' | 'panelReference'>,
    panelId: string,
  ) {
    const versions = await tx.panelVersion.findMany({
      where: { panel_id: panelId },
      select: { id: true, version_number: true, is_diff: true },
    });
    if (!versions || versions.length <= MAX_VERSIONS) return;
    const pinned = await tx.panelReference.findMany({
      where: { panel_id: panelId },
      select: { panel_version_id: true },
    });
    const drop = versionsToPrune(
      versions,
      new Set((pinned ?? []).map((row) => row.panel_version_id)),
    );
    if (!drop.length) return;
    for (const version of versions
      .filter((entry) => entry.is_diff && !drop.includes(entry.id))
      .sort((a, b) => a.version_number - b.version_number)) {
      const content = await this.contentOf(version.id);
      await tx.panelVersion.update({
        where: { id: version.id },
        data: { content: JSON.stringify(content), is_diff: false },
      });
    }
    await tx.panelVersion.deleteMany({ where: { id: { in: drop } } });
  }

  /* ---------- History ---------- */

  /** The panel's versions, newest first, without their content: who saved each and when, whether it is still open, and the version a restore brought back. */
  async listVersions(panelId: string, limit = MAX_VERSIONS) {
    const versions = await this.prisma.panelVersion.findMany({
      where: { panel_id: panelId },
      orderBy: { version_number: 'desc' },
      take: limit,
      select: { ...VERSION_META, is_original: true, creator: PERSON },
    });
    const rows = versions ?? [];
    // The people in each version's contributors, read once for the whole list.
    const ids = [...new Set(rows.flatMap((row) => row.contributors ?? []))];
    const people = ids.length
      ? await this.prisma.user.findMany({
          where: { id: { in: ids } },
          select: PERSON.select,
        })
      : [];
    const byId = new Map((people ?? []).map((person) => [person.id, person]));
    const numbers = new Map(rows.map((row) => [row.id, row.version_number]));
    const missing = rows
      .map((row) => row.parent_version_id)
      .filter((id): id is string => Boolean(id) && !numbers.has(id as string));
    if (missing.length) {
      const parents = await this.prisma.panelVersion.findMany({
        where: { id: { in: missing } },
        select: { id: true, version_number: true },
      });
      for (const parent of parents ?? [])
        numbers.set(parent.id, parent.version_number);
    }
    return rows.map((row, index) => {
      const parent = row.parent_version_id
        ? numbers.get(row.parent_version_id)
        : undefined;
      const restoredFrom =
        parent !== undefined && parent !== row.version_number - 1
          ? parent
          : null;
      return {
        id: row.id,
        version_number: row.version_number,
        saved_at: row.created_at,
        created_by: row.created_by,
        creator: row.creator,
        contributors: contributorsOf(row.created_by, row.contributors)
          .map(
            (id) =>
              byId.get(id) ?? (id === row.creator?.id ? row.creator : null),
          )
          .filter((person): person is NonNullable<typeof person> =>
            Boolean(person),
          ),
        open: index === 0 && row.is_current,
        current: index === 0,
        origin: row.is_original
          ? 'created'
          : restoredFrom !== null
            ? 'restored'
            : 'saved',
        restored_from: restoredFrom,
      };
    });
  }

  private async versionIn(panelId: string, versionId: string) {
    const version = await this.prisma.panelVersion.findUnique({
      where: { id: versionId },
      select: {
        id: true,
        panel_id: true,
        version_number: true,
        content: true,
        is_diff: true,
        created_at: true,
        creator: PERSON,
      },
    });
    // A version of another panel would show that panel's content, so it is treated as missing.
    if (!version || version.panel_id !== panelId)
      throw new NotFoundException(
        'That version does not exist for this panel.',
      );
    return version;
  }

  /** One version with its content and its text. */
  async getVersion(panel: { id: string; type: string }, versionId: string) {
    const version = await this.versionIn(panel.id, versionId);
    const content = await this.materialize(version);
    return {
      id: version.id,
      version_number: version.version_number,
      saved_at: version.created_at,
      creator: version.creator,
      content,
      text: panelText(panel.type, content),
    };
  }

  /** Two versions side by side: each one's content and its readable text (what the history's diff shows), and the JSON patch from the older to the newer. `compareWith` is a version id, or `current` for the newest; without it the version is compared with the one before it. */
  async diff(
    panel: { id: string; type: string },
    versionId: string,
    compareWith?: string,
  ) {
    const version = await this.versionIn(panel.id, versionId);
    let otherId: string | null;
    if (compareWith === 'current') {
      const newest = await this.prisma.panelVersion.findFirst({
        where: { panel_id: panel.id },
        orderBy: { version_number: 'desc' },
        select: { id: true },
      });
      otherId = newest?.id ?? null;
    } else if (compareWith) {
      otherId = compareWith;
    } else {
      const before = await this.prisma.panelVersion.findFirst({
        where: {
          panel_id: panel.id,
          version_number: { lt: version.version_number },
        },
        orderBy: { version_number: 'desc' },
        select: { id: true },
      });
      otherId = before?.id ?? null;
    }
    if (!otherId)
      throw new NotFoundException(
        'There is no version of this panel to compare with.',
      );
    const other = await this.versionIn(panel.id, otherId);
    const [older, newer] =
      other.version_number <= version.version_number
        ? [other, version]
        : [version, other];
    const [oldContent, newContent] = await Promise.all([
      this.materialize(older),
      this.materialize(newer),
    ]);
    const side = (row: typeof version, content: PanelContent) => ({
      id: row.id,
      version_number: row.version_number,
      saved_at: row.created_at,
      creator: row.creator,
      content,
      text: panelText(panel.type, content),
    });
    return {
      language: panelLanguage(panel.type, newContent),
      old_version: side(older, oldContent),
      new_version: side(newer, newContent),
      patch: jsonCompare(oldContent, newContent),
    };
  }

  /** Brings an older version back as a new, sealed version; nothing is deleted. */
  async restore(panelId: string, versionId: string, userId: string) {
    const source = await this.versionIn(panelId, versionId);
    const content = await this.materialize(source);
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "panels" WHERE "id" = ${panelId} FOR UPDATE`;
      const newest = await tx.panelVersion.findFirst({
        where: { panel_id: panelId },
        orderBy: { version_number: 'desc' },
        select: { version_number: true },
      });
      await tx.panelVersion.updateMany({
        where: { panel_id: panelId, is_current: true },
        data: { is_current: false },
      });
      const restored = await tx.panelVersion.create({
        data: {
          panel_id: panelId,
          content: JSON.stringify(content),
          version_number: (newest?.version_number ?? 0) + 1,
          created_by: userId,
          contributors: [userId],
          created_at: now,
          is_current: false,
          parent_version_id: source.id,
        },
        select: { id: true, version_number: true, created_at: true },
      });
      // trash: restored to an older version after the route's assertPanelAccess.
      await tx.panel.update({
        where: { id: panelId },
        data: { last_modified_at: now, last_modified_by: userId },
      });
      await this.prune(tx, panelId);
      return {
        panel_id: panelId,
        version_id: restored.id,
        version_number: restored.version_number,
        revision: revisionOf(restored),
        saved_at: restored.created_at,
        restored_from_version: source.version_number,
        version_open: false,
        content,
      };
    });
  }
}
