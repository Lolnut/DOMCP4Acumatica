// SPDX-License-Identifier: Apache-2.0

/**
 * Work that must finish before the process exits. A tool call goes on after its
 * client disconnects, so waiting for open connections is not enough: exiting
 * then can lose an Acumatica refresh token that was just rotated, or the audit
 * entry of a write that Acumatica already committed.
 */
const running = new Set<Promise<unknown>>();

export function track<T>(work: Promise<T>): Promise<T> {
  running.add(work);
  const done = () => void running.delete(work);
  work.then(done, done);
  return work;
}

/** Resolves once nothing tracked is running, including work started meanwhile. */
export async function whenIdle(): Promise<void> {
  while (running.size > 0) await Promise.allSettled(running);
}
