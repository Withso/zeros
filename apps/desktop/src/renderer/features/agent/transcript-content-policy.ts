export function shouldRenderTranscriptTurnInitially(input: {
  index: number;
  turnCount: number;
  anchorIndex: number;
  activeProviderSegment: boolean;
  pendingLocalTurn: boolean;
}): boolean {
  if (input.activeProviderSegment || input.pendingLocalTurn) return true;
  return input.anchorIndex >= 0
    ? Math.abs(input.index - input.anchorIndex) <= 4
    : input.index >= input.turnCount - 6;
}
