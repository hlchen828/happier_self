import { systemTasks } from '@happier-dev/cli-common';
import { HappierUpdatesDisabledError } from '@happier-dev/cli-common/firstPartyRuntime';

export type CliUpdateTaskResult = Readonly<{
  previousVersion: string;
  version: string;
  restarted: boolean;
}>;

/** Unregistered legacy entry point; refuses before parsing, probing or invoking callbacks. */
export function createCliUpdateHandler() {
  return async function* (
    _params: unknown,
    _context: Readonly<{ signal: AbortSignal; emit?: (event: unknown) => void }>,
  ): AsyncGenerator<never, CliUpdateTaskResult, void> {
    const error = new HappierUpdatesDisabledError();
    throw new systemTasks.SystemTaskExecutionError(error.code, error.message);
  };
}
