/** The ledger never asks a remote service. Only Vercel has a verify reap command. */
import type { LeftoverKind } from '../leftovers.js';

export const remoteSandboxes: LeftoverKind = {
  title: 'remote sandbox',
  onCleanup: { kind: 'keep' },
  observe() {
    return Promise.resolve([
      { kind: 'not_observed', what: 'remote sandboxes (vercel)', why: 'the ledger asks no remote service; run `npm run -s verify -- reap` with the key' },
      { kind: 'not_observed', what: 'remote sandboxes (e2b)', why: 'the ledger asks no remote service; check the E2B dashboard for this run' },
    ]);
  },
};
