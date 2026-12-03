import { resolveFirstPartyComponentPublicReleaseVariant } from '@happier-dev/cli-common/firstPartyRuntime';
import { commandExistsOnPath } from '@happier-dev/cli-common/process';

export async function maybeInstallCompanionCli({ channel, withCli, processEnv = process.env }) {
  if (!withCli) return { installed: false, reason: 'disabled' };
  const componentVariant = resolveFirstPartyComponentPublicReleaseVariant({ componentId: 'happier-cli', channel });
  if (componentVariant.installShims.some((shimName) => commandExistsOnPath(shimName, { env: processEnv }))) {
    return { installed: false, reason: 'already-installed' };
  }
  throw new Error('[self-host] Companion CLI is missing. Happier downloads and updates are disabled. Manually deploy an authorized custom CLI, or use --without-cli.');
}
