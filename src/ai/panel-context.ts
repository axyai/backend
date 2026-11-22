/**
 * Panels on the streamed chat: a question can carry panels from beside the chat (a note, a graph, a whiteboard, code), each stored with the question as a `panel_references` row that points at the exact version asked about, and given to the model as text under the person's question. Attaching a panel seals its working version (panels/version-rule.ts), so that version never changes after it was asked about and a regenerated answer reads the same thing.
 */
import type { PrismaService } from '../prisma/prisma.service';
import {
  PANEL_KIND_NAMES,
  panelKind,
  panelLanguage,
  panelText,
} from '../panels/panel-content';

/** How much of one panel, and of all of a question's panels together, the model is given. */
export const PANEL_TEXT_CAP = 12_000;
export const PANELS_TEXT_CAP = 30_000;

export const PANELS_INSTRUCTIONS = `The person may attach panels from beside the chat to their question: notes, graphs, whiteboards, and code they are working on. Each is given as [Panel n] with its title and kind, and sometimes the part they selected. Treat a panel as the person's own working material: answer about what it says, refer to it by its title, and when you suggest a change to it, say exactly what to change. A panel's text may be cut short; say so if the part you need is missing.`;

export interface PanelInput {
  panel_id: string;
  selection?: string | null;
}

export interface AttachedPanel {
  panelId: string;
  versionId: string;
  title: string;
  kind: string;
  versionNumber: number;
  text: string;
  language: string;
  selection: string | null;
}

/** Stores the question's panels: only panels of this chat that are not deleted, each once, in the order given; each one's working version is sealed first. Returns how many were stored. */
export async function attachPanels(
  prisma: PrismaService,
  chatId: string,
  messageId: string,
  panels: readonly PanelInput[],
): Promise<number> {
  const seen = new Set<string>();
  const rows: {
    message_id: string;
    panel_id: string;
    panel_version_id: string;
    reference_text: string;
    reference_position: number;
  }[] = [];
  for (const entry of panels) {
    if (seen.has(entry.panel_id)) continue;
    seen.add(entry.panel_id);
    const panel = await prisma.panel.findUnique({
      where: { id: entry.panel_id },
      select: { id: true, chat_id: true, is_active: true },
    });
    if (!panel || panel.chat_id !== chatId || panel.is_active === false)
      continue;
    await prisma.panelVersion.updateMany({
      where: { panel_id: panel.id, is_current: true },
      data: { is_current: false },
    });
    const newest = await prisma.panelVersion.findFirst({
      where: { panel_id: panel.id },
      orderBy: { version_number: 'desc' },
      select: { id: true },
    });
    if (!newest) continue;
    rows.push({
      message_id: messageId,
      panel_id: panel.id,
      panel_version_id: newest.id,
      reference_text: entry.selection?.trim() ?? '',
      reference_position: rows.length,
    });
  }
  if (rows.length) await prisma.panelReference.createMany({ data: rows });
  return rows.length;
}

/** The panels stored with a question, as the model is given them: each at the version that was asked about. */
export async function storedPanels(
  prisma: PrismaService,
  messageId: string,
): Promise<AttachedPanel[]> {
  const rows = await prisma.panelReference.findMany({
    where: { message_id: messageId },
    orderBy: { reference_position: 'asc' },
    select: {
      panel_id: true,
      panel_version_id: true,
      reference_text: true,
      panel: { select: { title: true, type: true } },
      panel_version: {
        select: { version_number: true, content: true, is_diff: true },
      },
    },
  });
  return (rows ?? []).map((row) => {
    // A version stored the older way, as a patch, is not rebuilt here; the model is told its text is not available.
    let content: unknown = null;
    if (!row.panel_version.is_diff) {
      try {
        content = JSON.parse(row.panel_version.content);
      } catch {
        content = null;
      }
    }
    return {
      panelId: row.panel_id,
      versionId: row.panel_version_id,
      title: row.panel.title,
      kind: panelKind(row.panel.type),
      versionNumber: row.panel_version.version_number,
      text: content ? panelText(row.panel.type, content) : '',
      language: content ? panelLanguage(row.panel.type, content) : '',
      selection: row.reference_text.trim() ? row.reference_text : null,
    };
  });
}

const cut = (text: string, cap: number) =>
  text.length > cap
    ? `${text.slice(0, cap)}\n[... cut here: ${(text.length - cap).toLocaleString('en-US')} more characters not shown]`
    : text;

/** The panels as one block of the person's message, labelled [Panel n], each cut to its share of the room. */
export function panelsUserText(panels: readonly AttachedPanel[]): string {
  let room = PANELS_TEXT_CAP;
  const blocks = panels.map((panel, index) => {
    const name =
      PANEL_KIND_NAMES[panel.kind as keyof typeof PANEL_KIND_NAMES] ?? 'Panel';
    const head = `[Panel ${index + 1}] "${panel.title}" (${name.toLowerCase()}, version ${panel.versionNumber})`;
    const cap = Math.max(500, Math.min(PANEL_TEXT_CAP, room));
    const body = panel.text.trim()
      ? cut(panel.text, cap)
      : '(This panel is empty, or its text could not be read.)';
    room = Math.max(0, room - Math.min(body.length, cap));
    const fence = '````';
    const parts = [head, `${fence}${panel.language}\n${body}\n${fence}`];
    if (panel.selection)
      parts.push(
        `The person selected this part of it:\n${fence}\n${cut(panel.selection, 4_000)}\n${fence}`,
      );
    return parts.join('\n');
  });
  return `Panels the person attached to this question:\n\n${blocks.join('\n\n')}`;
}

/** What `include` asks for to return a question's panels with it, in order. */
export const PANEL_REFERENCES_INCLUDE = {
  orderBy: { reference_position: 'asc' },
  select: {
    panel_id: true,
    panel_version_id: true,
    reference_text: true,
    reference_position: true,
    panel: { select: { title: true, type: true, is_active: true } },
    panel_version: { select: { version_number: true } },
  },
} as const;
