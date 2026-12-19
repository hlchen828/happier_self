import { readSessionRouteFromPathname } from '@/sync/domains/session/navigation/readSessionRouteFromPathname';

export function readSessionIdFromPathname(pathname: string | null | undefined): string | null {
    return readSessionRouteFromPathname(pathname)?.sessionId ?? null;
}
