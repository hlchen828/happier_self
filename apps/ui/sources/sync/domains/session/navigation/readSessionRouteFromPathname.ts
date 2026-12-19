export function readSessionRouteFromPathname(pathname: string | null | undefined): Readonly<{
    sessionId: string;
    routeSegment: string | undefined;
}> | null {
    const path = pathname?.trim().split(/[?#]/, 1)[0]?.replace(/\/+$/, '');
    const match = path && /^\/session\/([^/]+)(?:\/([^/]+)(?:\/.*)?)?$/.exec(path);
    if (!match) return null;

    const [, encodedId, routeSegment] = match;
    let sessionId: string;
    try {
        sessionId = decodeURIComponent(encodedId).trim();
    } catch {
        sessionId = encodedId.trim();
    }
    if (!sessionId) return null;
    // Only the static pages alongside /session/[id] take precedence over a session ID.
    if (!routeSegment && (sessionId === 'recent' || sessionId === 'archived' || sessionId === 'workbench')) return null;
    return { sessionId, routeSegment };
}
