/**
 * Budget for background task runs, with the rules of other background work: before a run starts,
 * its worst case (the run's cost cap) is reserved against today's daily cap and, for scheduled runs,
 * the background allowance too. Reservations of runs still going are held in memory so two parallel
 * runs can't both take the last of the allowance; `settle` releases one when its run ends (the real
 * cost is in usage by then, recorded by the runner).
 */
import { PROACTIVE_ROUTES } from "@steward/brain";
import { type DB, getProfile, localDate, localToDate, spendSince } from "@steward/core";
import type { Limits } from "../jobs.ts";

export interface TaskBudget {
  /** Reserve `worstUsd` for a run; false = not enough left (the run doesn't start). */
  reserve(worstUsd: number, ctx: { proactive: boolean }): Promise<boolean>;
  /** The run ended: release its reservation. */
  settle?(worstUsd: number, actualUsd: number, ctx: { proactive: boolean }): void;
  /** Runs can't start now for a reason other than money (a ChatGPT plan's usage limit): that reason, else null. */
  paused?(): string | null;
}

export function createTaskBudget(deps: { db: DB; limits: () => Limits; now?: () => Date; proactiveRoutes?: string[]; paused?: () => string | null }): TaskBudget {
  const now = deps.now ?? (() => new Date());
  const routes = deps.proactiveRoutes ?? PROACTIVE_ROUTES;
  let heldAll = 0;
  let heldBackground = 0;
  let lock: Promise<unknown> = Promise.resolve();

  const check = async (worstUsd: number, proactive: boolean): Promise<boolean> => {
    const { dailyBudgetUsd, proactiveBudgetUsd } = deps.limits();
    const tz = (await getProfile(deps.db)).timezone;
    const at = now();
    const since = localToDate(localDate(at, tz), "00:00", tz);
    const [background, total] = await Promise.all([spendSince(deps.db, since, routes), spendSince(deps.db, since)]);
    if (total + heldAll + worstUsd > dailyBudgetUsd) return false;
    if (proactive && background + heldBackground + worstUsd > proactiveBudgetUsd) return false;
    heldAll += worstUsd;
    if (proactive) heldBackground += worstUsd;
    return true;
  };

  return {
    ...(deps.paused && { paused: deps.paused }),
    // One reservation at a time: the check and the hold happen together.
    reserve(worstUsd, ctx) {
      const next = lock.then(() => check(worstUsd, ctx.proactive));
      lock = next.catch(() => {});
      return next;
    },
    settle(worstUsd, _actualUsd, ctx) {
      heldAll = Math.max(0, heldAll - worstUsd);
      if (ctx.proactive) heldBackground = Math.max(0, heldBackground - worstUsd);
    },
  };
}
