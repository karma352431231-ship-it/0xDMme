/** What the server said about this device's session since the app opened. */
export type SessionAnswer = 'waiting' | 'signed-out' | 'unknown';
export type WelcomeState = 'off' | 'checking' | 'shown';

/**
 * The home page is only for visitors: nobody signed in, no saved
 * conversations on this device and no public link being opened. A browser
 * where nobody ever started a sign-in gets it at once. Any other waits for the
 * server's answer, so an account that is about to open never sees it.
 */
export function welcomeState(input: {
  home: boolean;
  connected: boolean;
  localHistory: boolean;
  /** Nobody ever started a sign-in in this browser. */
  firstVisit: boolean;
  answer: SessionAnswer;
}): WelcomeState {
  if (!input.home || input.connected || input.localHistory) return 'off';
  if (input.answer === 'waiting')
    return input.firstVisit ? 'shown' : 'checking';
  return input.answer === 'signed-out' ? 'shown' : 'off';
}
