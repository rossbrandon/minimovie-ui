import { defineMiddleware } from 'astro:middleware';
import { getSession } from '@lib/api';
import { logger } from '@lib/logger';
import { requestContext } from '@lib/request-context';
import {
  getCookie,
  MARKER_COOKIE_NAME,
  SESSION_COOKIE_NAME,
} from '@lib/session';

const FOUR_HOURS = 14400;
const PUBLIC_CACHE_CONTROL = `public, max-age=0, s-maxage=${FOUR_HOURS}`;
const PRIVATE_CACHE_CONTROL = 'private, no-store';

// Must match the paths in the CDN's cache rule, which does the caching.
const PUBLIC_PAGE_PREFIXES = ['/movies/', '/series/', '/people/'];
const SEARCH_PATH = '/search';

// Paths that read `Astro.locals.user` server-side (redirect guards or
// rendering user fields). Other routes never look at locals.user, so we can
// skip the /auth/session round-trip entirely. Client islands are responsible
// for fetching session data on the routes that don't appear here.
const SESSION_REQUIRED_PATHS = ['/login', '/profile', '/watchlist'];

type MiddlewareContext = Parameters<Parameters<typeof defineMiddleware>[0]>[0];
type MiddlewareNext = Parameters<Parameters<typeof defineMiddleware>[0]>[1];

// `cf-timezone` is added by the CDN.
function getCfTimezone(request: Request): string | null {
  const tz = request.headers.get('cf-timezone');
  if (!tz) {
    return null;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return null;
  }
}

function isPublicPage(pathname: string): boolean {
  return (
    pathname === SEARCH_PATH ||
    PUBLIC_PAGE_PREFIXES.some((p) => pathname.startsWith(p))
  );
}

function needsServerSideSession(pathname: string): boolean {
  return SESSION_REQUIRED_PATHS.some((p) => pathname.startsWith(p));
}

async function resolveSession(context: MiddlewareContext): Promise<void> {
  const cookieHeader = context.request.headers.get('cookie') ?? '';
  if (getCookie(cookieHeader, MARKER_COOKIE_NAME) !== '1') {
    return;
  }
  const sessionToken = getCookie(cookieHeader, SESSION_COOKIE_NAME);
  if (!sessionToken) {
    return;
  }

  const session = await getSession(`${SESSION_COOKIE_NAME}=${sessionToken}`);
  if (session?.user) {
    context.locals.user = session.user;
    context.locals.unseenAchievementCount = session.unseenAchievementCount;
  }
}

// HTML 2xx responses and the bare-id -> slug 301s are worth caching at the
// edge. JSON, other redirects, and errors pass through unmodified.
function isCacheableResponse(response: Response): boolean {
  if (response.status === 301) {
    return true;
  }
  if (response.status >= 400) {
    return false;
  }
  const contentType = response.headers.get('content-type') ?? '';
  return contentType.includes('text/html');
}

// Astro appends cookies set through `Astro.cookies` after middleware returns, so
// pending ones have to be checked as well as the response header.
function setsCookie(context: MiddlewareContext, response: Response): boolean {
  return (
    response.headers.has('set-cookie') ||
    [...context.cookies.headers()].length > 0
  );
}

function getCacheControl(
  context: MiddlewareContext,
  response: Response
): string {
  const { method } = context.request;
  if (
    import.meta.env.DEV ||
    (method !== 'GET' && method !== 'HEAD') ||
    !isPublicPage(context.url.pathname) ||
    !isCacheableResponse(response)
  ) {
    return PRIVATE_CACHE_CONTROL;
  }
  if (setsCookie(context, response)) {
    logger.error('Public page tried to set a cookie; not caching it', {
      path: context.url.pathname,
    });
    return PRIVATE_CACHE_CONTROL;
  }
  return PUBLIC_CACHE_CONTROL;
}

// --- Security headers ---

const SCRIPT_SRC = [
  "'self'",
  "'unsafe-inline'",
  'https://static.cloudflareinsights.com',
];
const STYLE_SRC = ["'self'", "'unsafe-inline'"];
const IMG_SRC = [
  "'self'",
  'data:',
  'https://image.tmdb.org',
  'https://lh3.googleusercontent.com',
];
const FONT_SRC = ["'self'", 'data:'];
const CONNECT_SRC = ["'self'", 'https://api.minimovie.info'];
const LOCAL_CONNECT_SRC = [...CONNECT_SRC, 'http://localhost:8080'];

function cspDirective(name: string, sources: readonly string[]): string {
  return `${name} ${sources.join(' ')}`;
}

const BASE_CSP_DIRECTIVES = [
  cspDirective('default-src', ["'self'"]),
  cspDirective('script-src', SCRIPT_SRC),
  cspDirective('style-src', STYLE_SRC),
  cspDirective('img-src', IMG_SRC),
  cspDirective('font-src', FONT_SRC),
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
];

function getCspHeader(hostname: string): string {
  const isLocal = hostname === 'localhost' || hostname === '127.0.0.1';
  const connectSrc = cspDirective(
    'connect-src',
    isLocal ? LOCAL_CONNECT_SRC : CONNECT_SRC
  );
  return [...BASE_CSP_DIRECTIVES, connectSrc].join('; ');
}

function applySecurityHeaders(response: Response, hostname: string): Response {
  response.headers.set('Content-Security-Policy', getCspHeader(hostname));
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.headers.set(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=()'
  );
  return response;
}

// --- Request logging ---

function getRequestFields(
  context: MiddlewareContext,
  startTime: number
): Record<string, unknown> {
  const { headers, method } = context.request;
  return {
    method,
    path: context.url.pathname,
    duration_ms: Math.round(performance.now() - startTime),
    ip: headers.get('cf-connecting-ip'),
    country: headers.get('cf-ipcountry'),
    user_agent: headers.get('user-agent'),
    referer: headers.get('referer'),
    user_id: context.locals.user?.id,
  };
}

// --- Orchestration ---

async function handleRequest(
  context: MiddlewareContext,
  next: MiddlewareNext
): Promise<Response> {
  context.locals.user = null;
  context.locals.unseenAchievementCount = 0;
  context.locals.timezone = getCfTimezone(context.request);

  if (needsServerSideSession(context.url.pathname)) {
    await resolveSession(context);
  }

  const response = await next();
  response.headers.set('Cache-Control', getCacheControl(context, response));
  return applySecurityHeaders(response, context.url.hostname);
}

const onRequest = defineMiddleware((context, next) => {
  const cfRay = context.request.headers.get('cf-ray') ?? undefined;

  return requestContext.run({ cfRay }, async () => {
    const startTime = performance.now();
    try {
      const response = await handleRequest(context, next);
      logger.info('request', {
        ...getRequestFields(context, startTime),
        status: response.status,
      });
      return response;
    } catch (error) {
      logger.error(
        'request failed',
        { ...getRequestFields(context, startTime), status: 500 },
        error
      );
      throw error;
    }
  });
});

export { onRequest };
