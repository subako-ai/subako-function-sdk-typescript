import type { Event } from "./event.js";
import { host } from "./host.js";
import { answered, awaitAnswer } from "./loop.js";
import type { Tool } from "./tool.js";

// The same revision, keys and codes the Rust function SDK answers with.
const REVISION = "2026-07-28";
const PROTOCOL_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CLIENT_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;
/** The Events extension's `NotFound`. */
const NOT_FOUND = -32023;
/** The Events extension, as a server declares it under `capabilities.extensions`. */
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
const TOOLS_TTL_MS = 24 * 60 * 60 * 1000;

export interface ServerInfo {
	name: string;
	version: string;
}

export interface ServeOptions extends Partial<ServerInfo> {
	/** The events a session may subscribe to, in MCP's Events extension. */
	events?: readonly Event[];
}

declare const __SUBAKO_PACKAGE_NAME__: string | undefined;

export type Id = string | number;
type Message = {
	jsonrpc?: unknown;
	id?: unknown;
	method?: unknown;
	params?: unknown;
	result?: unknown;
	error?: unknown;
};

/** Writes a result, with the fields every result carries. */
export type Respond = (id: Id, fields: Record<string, unknown>) => void;
/** Writes a JSON-RPC error. */
export type Refuse = (id: Id | null, code: number, message: string, data?: unknown) => void;

/** The server's name and version: `info`'s, or the package's name from `subako-package.json`. */
export function serverInfo(info?: Partial<ServerInfo>): ServerInfo {
	return {
		name: info?.name ?? (typeof __SUBAKO_PACKAGE_NAME__ === "string" ? __SUBAKO_PACKAGE_NAME__ : "package"),
		version: info?.version ?? "0.0.0",
	};
}

/** Writes JSON-RPC lines to stdout, each result as `server` answers it. */
export function writer(server: ServerInfo): { respond: Respond; refuse: Refuse } {
	const out = host();
	const send = (message: Record<string, unknown>) => out.write(JSON.stringify({ jsonrpc: "2.0", ...message }));
	return {
		respond: (id, fields) =>
			send({ id, result: { ...fields, resultType: "complete", _meta: { [SERVER_INFO_KEY]: server } } }),
		refuse: (id, code, message, data) =>
			send({ id, error: data === undefined ? { code, message } : { code, message, data } }),
	};
}

/**
 * Refuses a request whose `_meta` does not name the revision this server
 * speaks and the client's capabilities; says whether it did.
 */
export function refusedMeta(id: Id, params: Record<string, unknown>, refuse: Refuse): boolean {
	const meta = (params._meta ?? {}) as Record<string, unknown>;
	const version = meta[PROTOCOL_VERSION_KEY];
	if (typeof version !== "string") {
		refuse(id, INVALID_PARAMS, `missing _meta ${PROTOCOL_VERSION_KEY}; this server speaks MCP ${REVISION}`);
		return true;
	}
	if (version !== REVISION) {
		refuse(id, UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
			supported: [REVISION],
			requested: version,
		});
		return true;
	}
	const capabilities = meta[CLIENT_CAPABILITIES_KEY];
	if (capabilities === null || typeof capabilities !== "object" || Array.isArray(capabilities)) {
		refuse(id, INVALID_PARAMS, `missing _meta ${CLIENT_CAPABILITIES_KEY}; this server speaks MCP ${REVISION}`);
		return true;
	}
	return false;
}

/** Indexes `events` by name, refusing two of one name. */
export function eventsByName(events: readonly Event[]): ReadonlyMap<string, Event> {
	const byName = new Map<string, Event>();
	for (const event of events) {
		if (byName.has(event.name)) throw new Error(`two events are named ${event.name}`);
		byName.set(event.name, event);
	}
	return byName;
}

/**
 * Answers `events/list` and `events/poll` from `events`; says whether
 * `method` was one of them.
 */
export function answerEvents(
	events: ReadonlyMap<string, Event>,
	id: Id,
	method: string,
	params: Record<string, unknown>,
	respond: Respond,
	refuse: Refuse,
): boolean {
	switch (method) {
		case "events/list":
			// Every event is on the first page, as every tool is.
			if ("cursor" in params) refuse(id, INVALID_PARAMS, "no such cursor");
			else respond(id, { events: Array.from(events.values(), (event) => event.listing()) });
			return true;
		case "events/poll": {
			const { name, cursor } = params;
			if (typeof name !== "string") {
				refuse(id, INVALID_PARAMS, "invalid events/poll params: name is not a string");
				return true;
			}
			if (cursor !== undefined && cursor !== null && typeof cursor !== "string") {
				refuse(id, INVALID_PARAMS, "invalid events/poll params: cursor is not a string");
				return true;
			}
			const event = events.get(name);
			if (event === undefined) {
				refuse(id, NOT_FOUND, `unknown event: ${name}`);
				return true;
			}
			awaitAnswer(id, () => refuse(id, INTERNAL_ERROR, `${name} returned a promise that nothing can settle`));
			void event.poll(params.arguments, cursor ?? undefined).then((polled) => {
				if (!answered(id)) return;
				if (!("error" in polled)) return respond(id, { ...polled });
				switch (polled.error) {
					case "invalid-arguments":
						return refuse(id, INVALID_PARAMS, polled.message);
					case "failed":
						return refuse(id, INTERNAL_ERROR, polled.message);
					default:
						return polled.error satisfies never;
				}
			});
			return true;
		}
		default:
			return false;
	}
}

/**
 * Answers the worker's MCP requests with `tools`, and the events in
 * `options`. Call it once, from the bundle's entry; the server's name
 * defaults to the package's name from `subako-package.json`.
 */
export function serve(tools: readonly Tool[], options?: ServeOptions): void {
	const byName = new Map<string, Tool>();
	for (const tool of tools) {
		if (byName.has(tool.name)) throw new Error(`two tools are named ${tool.name}`);
		byName.set(tool.name, tool);
	}
	const events = eventsByName(options?.events ?? []);
	const capabilities = events.size === 0 ? { tools: {} } : { tools: {}, extensions: { [EVENTS_EXTENSION]: {} } };
	const { respond, refuse } = writer(serverInfo(options));

	globalThis.__subako_deliver = (line) => {
		let message: Message;
		try {
			message = JSON.parse(line);
		} catch (error) {
			return refuse(null, PARSE_ERROR, `not JSON: ${(error as Error).message}`);
		}
		if (message === null || typeof message !== "object" || Array.isArray(message)) {
			return refuse(null, INVALID_REQUEST, "not a message");
		}
		const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : undefined;
		if (message.jsonrpc !== "2.0")
			return refuse(id ?? null, INVALID_REQUEST, `unknown JSON-RPC version: ${String(message.jsonrpc)}`);
		if (typeof message.method !== "string") {
			if (id !== undefined && ("result" in message || "error" in message)) return;
			return refuse(id ?? null, INVALID_REQUEST, "neither a request, a notification, nor a response");
		}
		if (id === undefined) return;
		const params = (message.params ?? {}) as Record<string, unknown>;
		if (refusedMeta(id, params, refuse)) return;
		if (answerEvents(events, id, message.method, params, respond, refuse)) return;
		switch (message.method) {
			case "server/discover":
				return respond(id, { supportedVersions: [REVISION], capabilities });
			case "tools/list":
				// Every tool is on the first page, so no cursor names another.
				if ("cursor" in params) return refuse(id, INVALID_PARAMS, "no such cursor");
				return respond(id, {
					tools: tools.map((tool) => tool.listing()),
					ttlMs: TOOLS_TTL_MS,
					cacheScope: "public",
				});
			case "tools/call": {
				if (typeof params.name !== "string")
					return refuse(id, INVALID_PARAMS, "invalid tools/call params: name is not a string");
				const tool = byName.get(params.name);
				if (tool === undefined)
					return respond(id, { content: [{ type: "text", text: `unknown tool: ${params.name}` }], isError: true });
				awaitAnswer(id, () =>
					respond(id, {
						content: [{ type: "text", text: `${tool.name} returned a promise that nothing can settle` }],
						isError: true,
					}),
				);
				void tool.call(params.arguments).then((result) => {
					if (answered(id)) respond(id, { ...result });
				});
				return;
			}
			default:
				return refuse(id, METHOD_NOT_FOUND, `unknown method: ${message.method}`);
		}
	};
}
