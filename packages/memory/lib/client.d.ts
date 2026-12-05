/**
 * Minimal MCP client for one basic-memory server.
 *
 * The host already ships a general `@deepseek-ai/dsh-mcp-client` bridge, but
 * this component deliberately owns its own connection: it registers a curated
 * tool surface (`memory_*`) instead of forwarding every server tool, and it
 * connects lazily on the first memory call, so a host whose basic-memory
 * container is down still boots and every other tool keeps working.
 *
 * The client connects over Streamable HTTP (`http://127.0.0.1:8010/mcp` for the
 * local Docker deployment), keeps at most one live connection, and treats a
 * transport failure as ending that connection: the next call reconnects.
 * Endpoint changes are read live, so saving a new settings URL reconnects on
 * the next call without a host restart.
 *
 * @module @xi4z/dsh-utils-memory/client
 */
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/client';
/** The subset of the plugin logger this module uses. */
export interface MemoryLogger {
    info(message: string): void;
    warn(message: string): void;
}
/** Construction options for {@link BmClient}. */
export interface BmClientOptions {
    /** Read the current MCP endpoint (live settings). */
    url(): string;
    /** Read the extra headers sent with every MCP request (live settings). */
    headers(): Record<string, string>;
    /** Model-facing client name reported during the MCP handshake. */
    clientName: string;
    /** Client version reported during the MCP handshake. */
    clientVersion: string;
    /** Read the current connect budget in milliseconds (live settings). */
    connectTimeoutMs(): number;
    /** Plugin logger for connection transitions. */
    logger: MemoryLogger;
}
/** One live MCP call's cancellation and budget. */
export interface BmCallOptions {
    /** Tool execution cancellation. */
    signal?: AbortSignal;
    /** Per-call budget in milliseconds. */
    timeoutMs: number;
}
/** Render any thrown value as one bounded, readable line. */
export declare function describeError(error: unknown): string;
/**
 * Stable identity of one connection: endpoint plus headers. A change to either
 * invalidates the live client so the next call reconnects.
 * @param url - MCP endpoint.
 * @param headers - extra request headers.
 * @returns a comparable key.
 */
export declare function connectionKey(url: string, headers: Record<string, string>): string;
/** One lazily connected basic-memory MCP endpoint. */
export declare class BmClient {
    private readonly options;
    private readonly lifetime;
    private client;
    private clientKey;
    private connecting;
    private connectingKey;
    /**
     * @param options - endpoint reader, handshake identity, timeouts and logger.
     */
    constructor(options: BmClientOptions);
    /** Endpoint of the live connection, or undefined when disconnected. */
    get connectedUrl(): string | undefined;
    /** Whether the plugin has been disposed and refuses further work. */
    get closed(): boolean;
    /**
     * Return the live client for the current endpoint, connecting when needed.
     * Concurrent first calls share one connection attempt.
     * @param signal - caller cancellation.
     * @returns the connected MCP client.
     */
    ensure(signal?: AbortSignal): Promise<Client>;
    /**
     * Call one basic-memory tool.
     * @param name - upstream MCP tool name (`bm_search` and friends).
     * @param args - upstream argument object.
     * @param options - cancellation and per-call budget.
     * @returns the raw MCP tool result.
     */
    call(name: string, args: Record<string, unknown>, options: BmCallOptions): Promise<CallToolResult>;
    /** Close the live connection without poisoning later calls (disposal). */
    close(): Promise<void>;
    private connect;
    /** Drop the current generation; its transport is closed in the background. */
    private reset;
}
