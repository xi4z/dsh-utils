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
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
/** Row name; the Loader mounts this package under `dsh-remote`. */
export declare const name = "dsh-remote";
/** The two Host services the row cannot work without. */
export declare const inject: string[];
/** Volatile Config fields arrive as live references; `.get()` snapshots. */
interface VolatileRef<T> {
    get(): T;
}
/** One setting as the Loader supplies it: a live reference, or a plain value in tests. */
type MaybeRef<T> = T | VolatileRef<T>;
/** The runtime shape `apply` receives. */
export interface RemoteConfig {
    readonly enabled?: MaybeRef<boolean>;
    readonly listenHost?: MaybeRef<string>;
    readonly listenPort?: MaybeRef<number>;
    readonly publicUrl?: MaybeRef<string>;
    readonly strategy?: MaybeRef<string>;
    readonly autoBootstrap?: MaybeRef<boolean>;
    readonly allowRemoteListen?: MaybeRef<boolean>;
    readonly bootstrapMaxPerMinute?: MaybeRef<number>;
    readonly logAuthCookie?: MaybeRef<boolean>;
    readonly autoSignIn?: MaybeRef<boolean>;
    readonly signInMaxPerMinute?: MaybeRef<number>;
}
/**
 * Settings-page schema. Every field is volatile so the configuration page can
 * read and write it: the Host exposes only volatile fields to settings pages,
 * and an activation-time field that stays non-volatile renders blank and makes
 * the page unsaveable. Authentication inputs are re-read on every request, so
 * saving them applies without a restart; the listener inputs are read once at
 * activation, so they apply after a Host restart.
 */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    enabled: z<boolean, boolean, "volatile-defined">;
    listenHost: z<string, string, "volatile-defined">;
    listenPort: z<number, number, "volatile-defined">;
    publicUrl: z<string, string, "volatile-defined">;
    strategy: z<"preserve-desktop-ui" | "passthrough" | "auto", "preserve-desktop-ui" | "passthrough" | "auto", "volatile-defined">;
    autoBootstrap: z<boolean, boolean, "volatile-defined">;
    allowRemoteListen: z<boolean, boolean, "volatile-defined">;
    bootstrapMaxPerMinute: z<number, number, "volatile-defined">;
    logAuthCookie: z<boolean, boolean, "volatile-defined">;
    autoSignIn: z<boolean, boolean, "volatile-defined">;
    signInMaxPerMinute: z<number, number, "volatile-defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    enabled: z<boolean, boolean, "volatile-defined">;
    listenHost: z<string, string, "volatile-defined">;
    listenPort: z<number, number, "volatile-defined">;
    publicUrl: z<string, string, "volatile-defined">;
    strategy: z<"preserve-desktop-ui" | "passthrough" | "auto", "preserve-desktop-ui" | "passthrough" | "auto", "volatile-defined">;
    autoBootstrap: z<boolean, boolean, "volatile-defined">;
    allowRemoteListen: z<boolean, boolean, "volatile-defined">;
    bootstrapMaxPerMinute: z<number, number, "volatile-defined">;
    logAuthCookie: z<boolean, boolean, "volatile-defined">;
    autoSignIn: z<boolean, boolean, "volatile-defined">;
    signInMaxPerMinute: z<number, number, "volatile-defined">;
}>>, "plain">;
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
export declare const LINK_SERVICE = "utilsRemote";
/** The public-link surface other components (notably `dsh-notify`) read. */
export interface RemoteLinkService {
    /** Normalized public root, or '' when `publicUrl` is unset/invalid. */
    readonly publicUrl: string;
    /** Public full-UI deep link to one Session, or undefined without a public root. */
    sessionUrl(sessionId: string): string | undefined;
}
/**
 * Build a public full-UI deep link from a public root.
 * @param publicUrl - configured public root (normalized here).
 * @param sessionId - full Session id.
 * @returns the link, or undefined when either input is unusable.
 */
export declare function sessionDeepLink(publicUrl: string, sessionId: string): string | undefined;
/**
 * Activate the proxy.
 * @param ctx - host Cordis context.
 * @param config - row config; volatile fields arrive as live references.
 */
export declare function apply(ctx: Context, config?: RemoteConfig): void;
export {};
