/**
 * A secret on its way to the one dialog that shows it. The operation store
 * keeps what a run gave back for as long as the app is open, so a token goes
 * through it in here: the first `take` gets it, and nothing holds it after.
 */
export interface Once { take(): string | null }

export function once(value: string | undefined): Once {
  let left = value || null;
  return {
    take: () => {
      const taken = left;
      left = null;
      return taken;
    },
  };
}
