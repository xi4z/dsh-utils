/**
 * `dsh-utils` remote component: the Host half.
 *
 * The Harness Web server answers loopback only, and its `/api` fence accepts
 * nothing but loopback, its own bind address, or a configured `trustedHosts`
 * authority. Publishing the GUI through a tunnel therefore needs one local hop
 * that speaks the loopback authority, which is what this row provides:
 *
 *   browser -> operator tunnel -> 127.0.0.1:<listenPort> -> 127.0.0.1:<webServer.port>
 *
 * The proxy rewrites `Host`/`Origin`/`Referer`, relays HTTP, SSE and WebSocket
 * traffic, and — on a desktop profile — answers the first `401` on `GET /` with
 * the tokenized URL the Host itself minted, because the desktop shell never
 * prints a startup URL an operator could paste. Authentication is unchanged:
 * no credential is read, no cookie is forged, and the `dsh-auth-*` cookie stays
 * the Host's own.
 *
 * On a desktop profile the UI policy is `preserve-desktop-ui`: the document,
 * its client modules and the fallback seat are relayed untouched, so the stock
 * desktop UI is what a remote browser gets. A web profile defaults to
 * `passthrough`, where the operator already holds the printed startup URL.
 *
 * Security boundary: this row listens on loopback only by default. It is not an
 * authentication layer — the operator's tunnel, or the Host's own cookie, is.
 *
 * @module dsh-utils/remote
 */
import z from '@deepseek-ai/schemastery';
import { installSignIn, } from './signin.js';
import { detectProfile, normalizeStrategyInput, resolveStrategy, } from './detect.js';
import { createProxy, isLoopbackHost, normalizePublicUrl, } from './proxy.js';
import { normalizeSessionId } from './embed.js';
/** Row name; the Loader mounts this package under `dsh-remote`. */
export const name = 'dsh-remote';
/** The two Host services the row cannot work without. */
export const inject = ['webServer', 'connection'];
/** Defaults, also used by the settings schema. */
const DEFAULTS = {
    enabled: false,
    listenHost: '127.0.0.1',
    listenPort: 3079,
    publicUrl: '',
    strategy: 'auto',
    autoBootstrap: true,
    allowRemoteListen: false,
    bootstrapMaxPerMinute: 6,
    logAuthCookie: false,
    autoSignIn: true,
    signInMaxPerMinute: 30,
};
/**
 * Settings-page schema. Every field is volatile so the configuration page can
 * read and write it: the Host exposes only volatile fields to settings pages,
 * and an activation-time field that stays non-volatile renders blank and makes
 * the page unsaveable. Authentication inputs are re-read on every request, so
 * saving them applies without a restart; the listener inputs are read once at
 * activation, so they apply after a Host restart.
 */
export const Config = z.object({
    enabled: z.boolean().default(DEFAULTS.enabled)
        .description('Start the loopback proxy at activation. Off by default; changing it takes a Host restart.')
        .volatile(),
    listenHost: z.string().default(DEFAULTS.listenHost)
        .description('Listen address of the proxy. Loopback only unless allowRemoteListen is set.')
        .volatile(),
    listenPort: z.natural().min(1).max(65535).default(DEFAULTS.listenPort)
        .description('Loopback port your tunnel forwards to.')
        .volatile(),
    publicUrl: z.string().default(DEFAULTS.publicUrl)
        .description('Public HTTPS root the tunnel publishes, e.g. https://dsh.example.com/. Needed for the desktop bootstrap.')
        .volatile(),
    strategy: z.union(['auto', 'preserve-desktop-ui', 'passthrough']).default(DEFAULTS.strategy)
        .description('auto: desktop keeps its stock UI and bootstraps auth; web stays passthrough.')
        .volatile(),
    autoBootstrap: z.boolean().default(DEFAULTS.autoBootstrap)
        .description('On 401 for GET /, redirect once to the Host-minted tokenized URL.')
        .volatile(),
    allowRemoteListen: z.boolean().default(DEFAULTS.allowRemoteListen)
        .description('Allow a non-loopback listen address. Only for a host-local tunnel that cannot dial loopback.')
        .volatile(),
    bootstrapMaxPerMinute: z.natural().min(1).max(120).default(DEFAULTS.bootstrapMaxPerMinute)
        .description('Redirect budget per peer per minute; stops a rejected cookie from ping-ponging.')
        .volatile(),
    logAuthCookie: z.boolean().default(DEFAULTS.logAuthCookie)
        .description('Echo a freshly minted dsh-auth-* cookie into the Host log. Off by default: the value is a live session credential.')
        .volatile(),
    autoSignIn: z.boolean().default(DEFAULTS.autoSignIn)
        .description('Sign a cookie-less browser into the Host\'s own port with its live launch token; independent of enabled.')
        .volatile(),
    signInMaxPerMinute: z.natural().min(1).max(600).default(DEFAULTS.signInMaxPerMinute)
        .description('Direct-port sign-in redirect budget per minute; stops a browser that refuses the cookie.')
        .volatile(),
});
/**
 * Service name this row provides for other dsh-utils components.
 *
 * It is a plain string (not a symbol) so an independently published package
 * such as `@xi4z/dsh-utils-notify` can read it without depending on this one.
 *
 * Cordis services share one name space across every loaded package, so the name
 * must be specific to this package: picking a generic name such as
 * `'dshRemote'` collides with any other row that provides it (the Host's own
 * remote bridge does), and registering a service twice throws — during a live
 * bundle activation that failed the install and rolled the update back.
 */
export const LINK_SERVICE = 'utilsRemote';
/**
 * Build a public full-UI deep link from a public root.
 * @param publicUrl - configured public root (normalized here).
 * @param sessionId - full Session id.
 * @returns the link, or undefined when either input is unusable.
 */
export function sessionDeepLink(publicUrl, sessionId) {
    const root = normalizePublicUrl(String(publicUrl ?? ''))?.href ?? '';
    const id = normalizeSessionId(String(sessionId ?? ''));
    if (root === '' || id === undefined)
        return undefined;
    const url = new URL(root);
    url.searchParams.set('session', id);
    return url.toString();
}
/** Build the live link service; it re-reads the volatile `publicUrl` on each call. */
function createLinkService(config) {
    const rootOf = () => normalizePublicUrl(String(unwrap(config.publicUrl) ?? ''))?.href ?? '';
    return {
        get publicUrl() {
            return rootOf();
        },
        sessionUrl(sessionId) {
            // A link is only useful while the proxy that injects the selector is on;
            // `publicUrl` alone stays readable so the settings page can show it.
            if (!normalize(config).enabled)
                return undefined;
            return sessionDeepLink(rootOf(), sessionId);
        },
    };
}
/** Snapshot one Config field, resolving a volatile reference. */
function unwrap(value) {
    if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
        return value.get();
    }
    return value;
}
/** Apply defaults and coerce types, tolerating a partially supplied config. */
function normalize(config) {
    const value = (key) => unwrap(config?.[key]);
    const port = Number(value('listenPort') ?? DEFAULTS.listenPort);
    const budget = Number(value('bootstrapMaxPerMinute') ?? DEFAULTS.bootstrapMaxPerMinute);
    const signInBudget = Number(value('signInMaxPerMinute') ?? DEFAULTS.signInMaxPerMinute);
    return {
        enabled: value('enabled') ?? DEFAULTS.enabled,
        listenHost: String(value('listenHost') ?? DEFAULTS.listenHost),
        listenPort: Number.isInteger(port) && port > 0 && port < 65_536 ? port : DEFAULTS.listenPort,
        publicUrl: String(value('publicUrl') ?? DEFAULTS.publicUrl),
        strategy: normalizeStrategyInput(value('strategy')),
        autoBootstrap: value('autoBootstrap') ?? DEFAULTS.autoBootstrap,
        allowRemoteListen: value('allowRemoteListen') ?? DEFAULTS.allowRemoteListen,
        bootstrapMaxPerMinute: Number.isInteger(budget) && budget > 0 ? budget : DEFAULTS.bootstrapMaxPerMinute,
        logAuthCookie: value('logAuthCookie') ?? DEFAULTS.logAuthCookie,
        autoSignIn: value('autoSignIn') ?? DEFAULTS.autoSignIn,
        signInMaxPerMinute: Number.isInteger(signInBudget) && signInBudget > 0 ? signInBudget : DEFAULTS.signInMaxPerMinute,
    };
}
/** Probe the desktop Host's own service without depending on its package. */
function hasDesktopService(ctx) {
    const get = ctx.get;
    if (typeof get !== 'function')
        return false;
    for (const service of ['desktopHost', 'desktop-host', 'desktopAuth']) {
        try {
            if (get.call(ctx, service) !== undefined)
                return true;
        }
        catch {
            // An unknown service name throws; keep probing.
        }
    }
    return false;
}
/** Effective strategy for the current config and detected profile. */
function currentStrategy(options, decision) {
    return resolveStrategy(options.strategy, { profile: decision.profile, publicUrl: options.publicUrl });
}
/**
 * Publish the link service under this package's own name.
 *
 * Cordis keeps one service name space for the whole Host, and registering a
 * name twice throws. An unrelated row already provides `dshRemote`, so this row
 * must not use that name; and because a live bundle activation that throws
 * fails the install, the provide itself is guarded as well: a missing link
 * service only costs a link line, never the whole plugin.
 * @param ctx - host Cordis context.
 * @param config - row config; the service re-reads volatile fields per call.
 * @param logger - row logger for a refused registration.
 */
function provideLinkService(ctx, config, logger) {
    const provide = ctx.provide;
    if (typeof provide !== 'function')
        return;
    const get = ctx.get;
    try {
        if (get?.call(ctx, LINK_SERVICE) !== undefined) {
            logger.warn(`dsh-remote: ${LINK_SERVICE} is already provided; keeping the existing service`);
            return;
        }
    }
    catch {
        // An unknown service name throws while probing; providing it is still right.
    }
    try {
        provide.call(ctx, LINK_SERVICE, createLinkService(config));
    }
    catch (error) {
        logger.error(`dsh-remote: cannot provide the ${LINK_SERVICE} link service: ${String(error)}`);
    }
}
/**
 * Activate the proxy.
 * @param ctx - host Cordis context.
 * @param config - row config; volatile fields arrive as live references.
 */
export function apply(ctx, config = {}) {
    const profile = detectProfile({
        electron: process.versions.electron,
        argv: process.argv,
        env: process.env,
        desktopService: hasDesktopService(ctx),
    });
    const initial = normalize(config);
    const resolved = currentStrategy(initial, profile);
    const logger = ctx.logger;
    logger.info(`dsh-remote: profile=${profile.profile} (${profile.reason}), strategy=${resolved.strategy} (${resolved.reason}), `
        + `enabled=${initial.enabled}, listen=${initial.listenHost}:${initial.listenPort}`);
    // Other dsh-utils rows (notify) read the public root from this service. It is
    // provided even when the proxy itself is off, so the address configured here
    // stays the single source of truth.
    provideLinkService(ctx, config, logger);
    const connection = ctx.connection;
    // Direct-port sign-in is independent of the proxy switch: it serves the host's
    // own listener. The wrapper reads the switch and the budget on every request,
    // so installing it once and toggling `autoSignIn` later applies without a
    // restart (the patch itself is inert while the switch is off).
    installSignIn(ctx, connection, {
        autoSignIn: config.autoSignIn,
        signInMaxPerMinute: config.signInMaxPerMinute,
        publicUrl: config.publicUrl,
    });
    if (!initial.enabled)
        return;
    if (!isLoopbackHost(initial.listenHost) && !initial.allowRemoteListen) {
        logger.error(`dsh-remote: refusing to listen on ${initial.listenHost} — the proxy rewrites the Host/Origin fence, `
            + 'so it is loopback-only unless allowRemoteListen is set');
        return;
    }
    const webServer = ctx.webServer;
    const upstreamPort = Number(webServer?.port);
    if (!Number.isInteger(upstreamPort) || upstreamPort <= 0) {
        logger.error('dsh-remote: the Web server has no listening port yet; the proxy was not started');
        return;
    }
    if (typeof connection?.authenticatedUrl !== 'function') {
        logger.error('dsh-remote: connection.authenticatedUrl is unavailable; the desktop bootstrap cannot work');
        return;
    }
    /**
     * Resolve the upstream on every request. The desktop Host picks an
     * OS-assigned port on each start, so caching it at activation would pin the
     * proxy to a dead port after the next Host restart.
     */
    const upstreamOf = () => {
        const live = ctx.webServer;
        const port = Number(live?.port);
        if (!Number.isInteger(port) || port <= 0) {
            throw new Error('the Web server reports no listening port');
        }
        return {
            host: live?.host !== undefined && live.host !== '' ? live.host : '127.0.0.1',
            port,
            protocol: live?.protocol === 'https:' ? 'https:' : 'http:',
        };
    };
    if (normalizePublicUrl(initial.publicUrl) === undefined && resolved.strategy === 'preserve-desktop-ui') {
        logger.warn('dsh-remote: publicUrl is not a usable absolute http(s) root; the 401 bootstrap stays off until it is');
    }
    const settings = () => {
        const current = normalize(config);
        return {
            publicUrl: current.publicUrl,
            strategy: currentStrategy(current, profile).strategy,
            autoBootstrap: current.autoBootstrap,
            bootstrapMaxPerMinute: current.bootstrapMaxPerMinute,
            logAuthCookie: current.logAuthCookie,
        };
    };
    const handle = createProxy({
        listenHost: initial.listenHost,
        listenPort: initial.listenPort,
        upstream: upstreamOf,
        settings,
        authenticatedUrl: (baseUrl) => connection.authenticatedUrl(baseUrl),
        logger: {
            info: (line) => logger.info(line),
            warn: (line) => logger.warn(line),
            error: (line) => logger.error(line),
        },
        describe: () => {
            const current = settings();
            return {
                profile: profile.profile,
                profileReason: profile.reason,
                strategy: current.strategy,
                strategyReason: currentStrategy(normalize(config), profile).reason,
                publicUrl: current.publicUrl,
                autoBootstrap: current.autoBootstrap,
                logAuthCookie: current.logAuthCookie,
            };
        },
    });
    ctx.effect(() => () => {
        void handle.close();
    }, 'dsh-remote: listener');
    void handle.start()
        .then((bound) => {
        const live = upstreamOf();
        logger.info(`dsh-remote: listening on ${bound.host}:${bound.port} -> ${live.protocol}//${live.host}:${live.port} `
            + `(upstream is re-resolved per request; ${handle.stats.requests} request(s) so far)`);
    })
        .catch((error) => {
        logger.error(`dsh-remote: cannot listen on ${initial.listenHost}:${initial.listenPort}: ${String(error)}`);
    });
}
//# sourceMappingURL=index.js.map