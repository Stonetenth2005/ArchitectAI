import AsyncStorage from '@react-native-async-storage/async-storage';

import type { PlanVersion } from '@/services/api';

/**
 * The backend can list sessions but has no endpoint that returns a stored drawing, so the
 * latest drawing of each session is kept on the device. This is what lets "Saved Plans" reopen
 * a plan, and lets the app come back to the plan that was open when it was closed.
 */

const planKey = (sessionId: string) => `architectai_plan_${sessionId}`;
const ACTIVE_SESSION_KEY = 'architectai_active_session';

export async function savePlan(plan: PlanVersion): Promise<void> {
  try {
    await AsyncStorage.multiSet([
      [planKey(plan.sessionId), JSON.stringify(plan)],
      [ACTIVE_SESSION_KEY, plan.sessionId],
    ]);
  } catch {
    // Caching is best-effort; the plan is still on screen and on the server.
  }
}

export async function loadPlan(sessionId: string): Promise<PlanVersion | null> {
  try {
    const raw = await AsyncStorage.getItem(planKey(sessionId));
    return raw ? (JSON.parse(raw) as PlanVersion) : null;
  } catch {
    return null;
  }
}

/** The plan that was open last time, if any. */
export async function loadActivePlan(): Promise<PlanVersion | null> {
  try {
    const sessionId = await AsyncStorage.getItem(ACTIVE_SESSION_KEY);
    return sessionId ? await loadPlan(sessionId) : null;
  } catch {
    return null;
  }
}

export async function clearActivePlan(): Promise<void> {
  try {
    await AsyncStorage.removeItem(ACTIVE_SESSION_KEY);
  } catch {
    // Nothing to do.
  }
}
