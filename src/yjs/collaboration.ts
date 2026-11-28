/**
 * The one place that decides whether a chat's notes are edited together live: the chat owner's plan must include `collaboration` (common/plan-limits.ts, the pricing row "Collaborative editing and chat"). Without it a note saves as it always has (a save with its base revision, a 409 on a conflict). Seeing who is here, typing, and messages arriving live are for every shared chat whatever the plan, and are not decided here.
 */
import type { PrismaService } from '../prisma/prisma.service';
import type { PlanLimitsService } from '../common/plan-limits.service';

export async function liveNotesAllowed(
  prisma: PrismaService,
  plans: Pick<PlanLimitsService, 'allowance'>,
  chatId: string,
): Promise<boolean> {
  const chat = await prisma.chat.findUnique({
    where: { id: chatId },
    select: { created_by: true },
  });
  if (!chat?.created_by) return false;
  const allowance = await plans.allowance(chat.created_by);
  return allowance.entitlements.collaboration === true;
}
