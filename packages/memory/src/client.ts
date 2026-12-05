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

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { CallToolResult } from '@modelcontextprotocol/client'

/** The subset of the plugin logger this module uses. */
export interface MemoryLogger {
  info(message: string): void
  warn(message: string): void
}

/** Construction options for {@link BmClient}. */
export interface BmClientOptions {
  /** Read the current MCP endpoint (live settings). */
  url(): string
  /** Read the extra headers sent with every MCP request (live settings). */
  headers(): Record<string, string>
  /** Model-facing client name reported during the MCP handshake. */
  clientName: string
  /** Client version reported during the MCP handshake. */
  clientVersion: string
  /** Read the current connect budget in milliseconds (live settings). */
  connectTimeoutMs(): number
  /** Plugin logger for connection transitions. */
  logger: MemoryLogger
}

/** One live MCP call's cancellation and budget. */
export interface BmCallOptions {
  /** Tool execution cancellation. */
  signal?: AbortSignal
  /** Per-call budget in milliseconds. */
  timeoutMs: number
}

/** Render any thrown value as one bounded, readable line. */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message.replace(/\s+/gu, ' ').trim()
    return message === '' ? error.name : message
  }
  return String(error).replace(/\s+/gu, ' ').trim()
}

/**
 * Stable identity of one connection: endpoint plus headers. A change to either
 * invalidates the live client so the next call reconnects.
 * @param url - MCP endpoint.
 * @param headers - extra request headers.
 * @returns a comparable key.
 */
export function connectionKey(url: string, headers: Record<string, string>): string {
  const pairs = Object.entries(headers).sort(([a], [b]) => a.localeCompare(b))
  return JSON.stringify([url, pairs])
}

/** One lazily connected basic-memory MCP endpoint. */
export class BmClient {
  private readonly options: BmClientOptions
  private readonly lifetime = new AbortController()
  private client: Client | undefined
  private clientKey: string | undefined
  private connecting: Promise<Client> | undefined
  private connectingKey: string | undefined

  /**
   * @param options - endpoint reader, handshake identity, timeouts and logger.
   */
  constructor(options: BmClientOptions) {
    this.options = options
  }

  /** Endpoint of the live connection, or undefined when disconnected. */
  get connectedUrl(): string | undefined {
    if (this.client === undefined) return undefined
    return this.clientKey === undefined ? undefined : (JSON.parse(this.clientKey) as [string])[0]
  }

  /** Whether the plugin has been disposed and refuses further work. */
  get closed(): boolean {
    return this.lifetime.signal.aborted
  }

  /**
   * Return the live client for the current endpoint, connecting when needed.
   * Concurrent first calls share one connection attempt.
   * @param signal - caller cancellation.
   * @returns the connected MCP client.
   */
  async ensure(signal?: AbortSignal): Promise<Client> {
    if (this.lifetime.signal.aborted) throw new Error('dsh-memory: the client was disposed')
    const url = this.options.url()
    const headers = this.options.headers()
    const key = connectionKey(url, headers)
    if (this.client !== undefined && this.clientKey === key) return this.client
    if (this.connecting !== undefined && this.connectingKey === key) return this.connecting
    // A changed endpoint/header set or a dead generation: drop the old client first.
    this.reset()
    const attempt = this.connect(url, headers, key, signal)
    this.connecting = attempt
    this.connectingKey = key
    try {
      return await attempt
    } finally {
      if (this.connecting === attempt) {
        this.connecting = undefined
        this.connectingKey = undefined
      }
    }
  }

  /**
   * Call one basic-memory tool.
   * @param name - upstream MCP tool name (`bm_search` and friends).
   * @param args - upstream argument object.
   * @param options - cancellation and per-call budget.
   * @returns the raw MCP tool result.
   */
  async call(name: string, args: Record<string, unknown>, options: BmCallOptions): Promise<CallToolResult> {
    const client = await this.ensure(options.signal)
    const signal = options.signal === undefined
      ? this.lifetime.signal
      : AbortSignal.any([options.signal, this.lifetime.signal])
    try {
      return await client.callTool({ name, arguments: args }, { signal, timeout: options.timeoutMs })
    } catch (error) {
      // A caller cancellation is not a transport failure: keep the connection.
      if (options.signal?.aborted === true) throw error
      // The transport may be gone (server restart, endpoint change). Drop this
      // generation so the next call reconnects instead of failing forever.
      this.reset()
      throw new Error(
        'basic-memory call ' + name + ' failed (' + this.options.url() + '): ' + describeError(error)
        + ' — check the container (docker ps), the endpoint, and that the URL ends with /mcp.',
        { cause: error },
      )
    }
  }

  /** Close the live connection without poisoning later calls (disposal). */
  async close(): Promise<void> {
    this.lifetime.abort(new Error('dsh-memory disposed'))
    const client = this.client
    this.client = undefined
    this.clientKey = undefined
    this.connecting = undefined
    this.connectingKey = undefined
    if (client !== undefined) await client.close().catch(() => undefined)
  }

  private async connect(url: string, headers: Record<string, string>, key: string, signal?: AbortSignal): Promise<Client> {
    const client = new Client(
      { name: this.options.clientName, version: this.options.clientVersion },
      { capabilities: {}, versionNegotiation: { mode: 'auto' } },
    )
    const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } })
    const combined = signal === undefined
      ? this.lifetime.signal
      : AbortSignal.any([signal, this.lifetime.signal])
    const timeout = this.options.connectTimeoutMs()
    try {
      await client.connect(transport, { signal: combined, timeout })
    } catch (error) {
      await client.close().catch(() => undefined)
      if (this.lifetime.signal.aborted) throw new Error('dsh-memory: the client was disposed')
      throw new Error(
        'basic-memory MCP connect failed (' + url + '): ' + describeError(error)
        + ' — start the container (docker compose up -d in the basic-memory checkout) and confirm the endpoint.',
        { cause: error },
      )
    }
    this.client = client
    this.clientKey = key
    const server = client.getServerVersion()
    this.options.logger.info(
      'dsh-memory: connected to ' + (server === undefined ? 'basic-memory' : server.name + ' ' + server.version)
      + ' at ' + url,
    )
    return client
  }

  /** Drop the current generation; its transport is closed in the background. */
  private reset(): void {
    const client = this.client
    this.client = undefined
    this.clientKey = undefined
    if (client !== undefined) {
      void client.close().catch((error: unknown) => {
        this.options.logger.warn('dsh-memory: closing the previous MCP connection failed: ' + describeError(error))
      })
    }
  }
}
