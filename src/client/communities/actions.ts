export interface CommunityActions {
  /** Changes the community and redraws the screen with the confirmed state. */
  mutate: (operation: string, data: Record<string, unknown>) => Promise<void>;
  /** The same change for work already running inside `query`. */
  save: (operation: string, data: Record<string, unknown>) => Promise<void>;
  query: (work: () => Promise<void>) => Promise<void>;
  request: (
    operation: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
  /** Ends when the person leaves the community screen. */
  signal: AbortSignal;
}
