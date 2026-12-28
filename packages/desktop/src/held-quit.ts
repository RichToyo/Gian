/**
 * A quit (⌘Q) that arrives while a restart or an update waits for the Host to
 * end. Two things can't shut the Host down at once, so the quit is kept.
 *
 * What was asked last counts. Once the Host has ended the app quits, and
 * doesn't start again: an app that comes back after ⌘Q has forgotten what it
 * was asked. An update that was downloaded stays ready for the next time. If
 * the Host doesn't end, the quit is cancelled as any other quit is, and the
 * app can be used on.
 */
export class HeldQuit {
  private held = false;

  constructor(private readonly quit: () => void) {}

  hold(): void {
    this.held = true;
  }

  /** The Host has ended: quits if that was asked, else starts the replacement. */
  quitOr(startReplacement: () => boolean | Promise<boolean>): boolean | Promise<boolean> {
    if (!this.cancel()) return startReplacement();
    this.quit();
    return true;
  }

  /** Forgets the quit. True if there was one. */
  cancel(): boolean {
    const held = this.held;
    this.held = false;
    return held;
  }
}
