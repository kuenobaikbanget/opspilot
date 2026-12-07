/** True when a stored report came from the agent's current socket and is inside the stale window. */
export function reportIsCurrent(
  sessionId: string | null,
  currentSession: string | undefined,
  observedAt: Date,
  staleAfterSeconds: number,
  now = new Date(),
): boolean {
  return sessionId !== null && sessionId === currentSession &&
    now.getTime() - observedAt.getTime() <= staleAfterSeconds * 1000;
}
