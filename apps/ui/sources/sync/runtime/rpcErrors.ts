export type { RpcErrorCode } from '@happier-dev/protocol/rpc';
export {
  createRpcCallError,
  interpretRpcResult,
  isRpcMethodNotAvailableError,
  isRpcMethodNotFoundError,
  readRpcErrorCode,
  RpcError,
  type RpcErrorCarrier,
} from '@happier-dev/protocol/rpcErrors';

import { RPC_ERROR_CODES, RPC_ERROR_MESSAGES } from '@happier-dev/protocol/rpc';
import { isRpcMethodNotAvailableError, isRpcMethodNotFoundError, readRpcErrorCode } from '@happier-dev/protocol/rpcErrors';

/** Legacy relays sometimes omit the code. Never let legacy text override a structured error. */
export function remoteRpcIssue(error: unknown) {
    const code = readRpcErrorCode(error);
    const message = !code && error instanceof Error ? error.message : null;
    if (isRpcMethodNotAvailableError(error) || isRpcMethodNotFoundError(error)
        || message === RPC_ERROR_MESSAGES.METHOD_NOT_AVAILABLE || message === RPC_ERROR_MESSAGES.METHOD_NOT_FOUND) return 'missing';
    if (code === RPC_ERROR_CODES.FORBIDDEN || message === RPC_ERROR_MESSAGES.FORBIDDEN) return 'denied';
    return null;
}
