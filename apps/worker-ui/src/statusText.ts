/** Shared display text for the Task 3 sidecar states and core lifecycle states. */

export const STATE_LABEL: Record<string, string> = {
  DOWN: 'Stopped',
  STARTING: 'Starting…',
  PAUSED: 'Paused',
  ERROR: 'Error',
  IDLE: 'Ready for work',
  RESERVED: 'Assigned',
  LOADING: 'Loading model',
  EXECUTING: 'Working',
};

export const STATE_HINT: Record<string, string> = {
  DOWN: 'The worker is not running. Enroll this computer or press Start contributing.',
  STARTING: 'The worker is starting and will report in a moment.',
  PAUSED: 'The worker is stopped and will wait until you resume.',
  ERROR:
    'The worker stopped after repeated failures. Read the last error, then try Start contributing again.',
  IDLE: 'The worker is connected and waiting for EasyAI to send a job.',
  RESERVED: 'EasyAI assigned a job; the worker is preparing it.',
  LOADING: 'The worker is loading the model this job needs.',
  EXECUTING: 'The worker is producing tokens for a job.',
};

export function stateLabel(state: string): string {
  return STATE_LABEL[state] ?? state;
}
