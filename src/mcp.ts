// Serves a server built with the official MCP TypeScript SDK
// (`@modelcontextprotocol/server`) over the runtime's stdio.

import "./globals.js";

import { serveStdio } from "@modelcontextprotocol/server/stdio";

import type { Event } from "./event.js";
import { host } from "./host.js";
import { answered, awaitAnswer } from "./loop.js";
import {
	answerEvents,
	EVENTS_EXTENSION,
	eventsByName,
	type Id,
	refusedMeta,
	type ServerInfo,
	serverInfo,
	writer,
} from "./server.js";

type JsonRpc = { id?: Id; method?: string; params?: unknown; result?: unknown; error?: unknown };

export interface ServeMcpOptions {
	/**
	 * The events a session may subscribe to, in MCP's Events extension, which
	 * the official SDK does not serve: the transport answers them itself.
	 */
	events?: readonly Event[];
	/** The name and version events' answers carry; the package's name by default. */
	info?: Partial<ServerInfo>;
}

/**
 * An MCP transport over the runtime: each stdin line in, one stdout line out.
 * It answers `events/list` and `events/poll` from `events` itself, and adds
 * the Events extension to the server's `server/discover` answer.
 */
export class SubakoTransport {
	onmessage?: (message: JsonRpc) => void;
	onerror?: (error: Error) => void;
	onclose?: () => void;

	private readonly events: ReadonlyMap<string, Event>;
	private readonly info: ServerInfo;
	/** `server/discover` requests the server has yet to answer. */
	private readonly discovering = new Set<Id>();

	constructor(options: ServeMcpOptions = {}) {
		this.events = eventsByName(options.events ?? []);
		this.info = serverInfo(options.info);
	}

	async start(): Promise<void> {
		globalThis.__subako_deliver = (line) => {
			let message: JsonRpc;
			try {
				message = JSON.parse(line);
			} catch (error) {
				this.onerror?.(error as Error);
				return;
			}
			const { id } = message;
			if (this.events.size > 0 && id !== undefined && typeof message.method === "string") {
				const params = (message.params ?? {}) as Record<string, unknown>;
				if (message.method.startsWith("events/")) {
					const { respond, refuse } = writer(this.info);
					if (refusedMeta(id, params, refuse)) return;
					if (answerEvents(this.events, id, message.method, params, respond, refuse)) return;
				}
				if (message.method === "server/discover") this.discovering.add(id);
			}
			if (id !== undefined && typeof message.method === "string") {
				awaitAnswer(
					id,
					() =>
						void this.send({
							jsonrpc: "2.0",
							id,
							error: { code: -32603, message: `${message.method} returned a promise that nothing can settle` },
						} as JsonRpc),
				);
			}
			this.onmessage?.(message);
		};
	}

	async send(message: JsonRpc): Promise<void> {
		if (message.id !== undefined && ("result" in message || "error" in message)) answered(message.id);
		host().write(JSON.stringify(this.discovered(message)));
	}

	/** `message` with the Events extension added, where it answers `server/discover`. */
	private discovered(message: JsonRpc): JsonRpc {
		if (message.id === undefined || !this.discovering.delete(message.id)) return message;
		const result = message.result as { capabilities?: { extensions?: Record<string, unknown> } } | undefined;
		if (result === undefined) return message;
		const capabilities = result.capabilities ?? {};
		return {
			...message,
			result: {
				...result,
				capabilities: { ...capabilities, extensions: { ...capabilities.extensions, [EVENTS_EXTENSION]: {} } },
			},
		};
	}

	async close(): Promise<void> {
		this.onclose?.();
	}
}

/**
 * Answers the worker's requests with the server `create` makes, as
 * `serveStdio` from the official SDK does on a process's stdio, and the events
 * in `options`.
 *
 * ```ts
 * serveMcp(() => {
 *   const server = new McpServer({ name: "github", version: "0.1.0" });
 *   server.registerTool("repo", { ... }, async (input) => { ... });
 *   return server;
 * });
 * ```
 */
export function serveMcp(create: Parameters<typeof serveStdio>[0], options?: ServeMcpOptions): void {
	serveStdio(create, {
		transport: new SubakoTransport(options) as never,
		onerror: (error: unknown) => console.error(error),
	} as never);
}
