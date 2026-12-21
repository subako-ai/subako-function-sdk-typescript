// Events a package offers, in MCP's Events extension: something a session
// subscribes to and is told of later, with nobody calling a tool. They answer
// as the Rust function SDK's `event.rs` does, cursor spelling included.
//
// Subako asks for an event's occurrences by polling. A subscription starts
// with one call of the event's `start`, which answers where "now" is, and
// every poll after it hands back the cursor the call before answered.

import { check, type InputOf, isSchema, type JsonSchema, jsonSchemaOf, type Schema } from "./schema.js";

/** One occurrence: what happened, under an id that is the same each time it is reported. */
export interface Occurred<D> {
	id: string;
	data: D;
	/** When it happened, as an RFC 3339 timestamp. Left out, it is when the poll that found it ran. */
	at?: string;
}

/** What a poll found: the occurrences since its cursor, and the cursor the next poll starts from. */
export interface Polled<D> {
	events: readonly Occurred<D>[];
	cursor: string;
	/**
	 * How long the next poll should wait. Subako polls no sooner than its own
	 * floor, whatever this says. It outranks the event's `backoff` for this one poll.
	 */
	pollAgainInMs?: number;
	/** More occurrences are waiting past the cursor. */
	more?: boolean;
}

/**
 * Waits `firstMs` after a poll that found nothing, twice as long after each
 * one more in a row, and never longer than `longestMs`. A poll that finds
 * something starts it over.
 */
export interface Backoff {
	firstMs: number;
	longestMs: number;
}

export interface EventDefinition<I extends Schema | JsonSchema, D> {
	/** What a subscription names the event by. */
	name: string;
	/** What the model reads to decide whether to subscribe. */
	description: string;
	/** The arguments that narrow a subscription, as a schema that validates or a JSON Schema. */
	input?: I;
	/** Runs once when a session subscribes, and answers the cursor that means "from now". */
	start(input: InputOf<I>): string | Promise<string>;
	/** Runs for every poll after it, with the cursor the run before answered. */
	poll(input: InputOf<I>, cursor: string): Polled<D> | Promise<Polled<D>>;
	/** Has a subscription polled less often the longer nothing happens on it. */
	backoff?: Backoff;
}

/** An event as `events/list` names it and `events/poll` runs it. */
export interface Event {
	readonly name: string;
	/** The entry `events/list` carries. */
	listing(): Record<string, unknown>;
	/** The `events/poll` result, or why there is none. */
	poll(args: unknown, cursor: string | undefined, now?: Date): Promise<PollResult | PollError>;
}

/** The extension's `events/poll` result, before the fields every result carries. */
export interface PollResult {
	events: Record<string, unknown>[];
	cursor: string;
	hasMore: boolean;
	truncated: false;
	nextPollMs?: number;
}

/** Why a poll has no answer: the subscription's arguments, or the event's own failure. */
export interface PollError {
	error: "invalid-arguments" | "failed";
	message: string;
}

const NO_ARGUMENTS: JsonSchema = { type: "object", properties: {} };

export function event<I extends Schema | JsonSchema = JsonSchema, D = unknown>(
	definition: EventDefinition<I, D>,
): Event {
	const input: Schema | JsonSchema = definition.input ?? NO_ARGUMENTS;
	const inputSchema = jsonSchemaOf(input, "input");
	if (inputSchema.type !== "object") {
		throw new TypeError(`event ${definition.name}: its input must be an object schema`);
	}
	const listing = {
		name: definition.name,
		description: definition.description,
		inputSchema,
		delivery: ["poll"],
	};
	const run = async <T>(work: () => T | Promise<T>): Promise<{ value: T } | PollError> => {
		try {
			return { value: await work() };
		} catch (error) {
			return { error: "failed", message: error instanceof Error ? error.message : String(error) };
		}
	};
	return {
		name: definition.name,
		listing: () => listing,
		poll: async (args, cursor, now = new Date()) => {
			let parsed: unknown = args ?? {};
			if (isSchema(input)) {
				const checked = await check(input, parsed);
				if ("refusal" in checked) return { error: "invalid-arguments", message: checked.refusal };
				parsed = checked.value;
			}
			const arguments_ = parsed as InputOf<I>;
			if (cursor === undefined) {
				const started = await run(() => definition.start(arguments_));
				if ("error" in started) return started;
				if (typeof started.value !== "string") return failed("start must answer a string cursor");
				// Nothing has been polled for yet, so nothing is counted.
				return { events: [], cursor: held(started.value).withQuiet(0).toString(), hasMore: false, truncated: false };
			}
			const kept = Held.read(cursor);
			const polled = await run(() => definition.poll(arguments_, kept.cursor));
			if ("error" in polled) return polled;
			const answered = erase(definition.name, polled.value, now);
			if ("error" in answered) return answered;
			return pace(definition.backoff, answered, kept);
		},
	};
}

function failed(message: string): PollError {
	return { error: "failed", message };
}

function erase<D>(name: string, polled: Polled<D>, now: Date): PollResult | PollError {
	if (typeof polled?.cursor !== "string") return failed("poll must answer a string cursor");
	const events: Record<string, unknown>[] = [];
	for (const occurred of polled.events ?? []) {
		let data: unknown;
		try {
			const text = JSON.stringify(occurred.data);
			if (text === undefined) return failed("an event's data is not JSON");
			data = JSON.parse(text);
		} catch (error) {
			return failed(`an event's data is not JSON: ${(error as Error).message}`);
		}
		events.push({ eventId: String(occurred.id), name, timestamp: occurred.at ?? rfc3339(now), data });
	}
	const wait = polled.pollAgainInMs === undefined ? undefined : millis(polled.pollAgainInMs);
	return {
		events,
		cursor: polled.cursor,
		hasMore: polled.more === true,
		truncated: false,
		...(wait === undefined ? {} : { nextPollMs: wait }),
	};
}

/**
 * `answered` as Subako is handed it: its cursor with what `kept` held beside
 * it, the count of polls in a row that found nothing brought up to this one,
 * and, where the event backs off, the wait the count asks for unless the poll
 * named one.
 */
function pace(backoff: Backoff | undefined, answered: PollResult, kept: Held): PollResult {
	const quiet = answered.events.length === 0 && !answered.hasMore ? Math.min(kept.quiet() + 1, U32_MAX) : 0;
	const wait = answered.nextPollMs ?? (backoff === undefined ? undefined : backoffWait(backoff, quiet));
	const { nextPollMs: _, ...rest } = answered;
	return {
		...rest,
		cursor: new Held(kept.kept, answered.cursor).withQuiet(quiet).toString(),
		...(wait === undefined ? {} : { nextPollMs: wait }),
	};
}

/** The wait after `quiet` polls in a row found nothing; none after one that found something. */
export function backoffWait(backoff: Backoff, quiet: number): number | undefined {
	if (quiet === 0) return undefined;
	const first = millis(backoff.firstMs);
	const longest = Math.max(millis(backoff.longestMs), first);
	// Past 64 doublings any first wait is already the longest.
	return Math.min(first * 2 ** Math.min(quiet - 1, 64), longest);
}

const U32_MAX = 4_294_967_295;

function millis(ms: number): number {
	return Number.isFinite(ms) ? Math.max(0, Math.floor(ms)) : 0;
}

/**
 * An event's cursor as Subako holds it: the package's own cursor, and what
 * this SDK keeps beside it between polls, by name. It is spelled as the mark,
 * then `;name=value` for each thing kept, then a colon and the package's
 * cursor as it stands. A name or a value spells `%`, `;`, `:` and `=` as
 * `%25`, `%3B`, `%3A` and `%3D`, so the first colon past the mark ends what is
 * kept, and whatever follows it is the package's.
 */
export class Held {
	static readonly MARK = "subako.cursor.v1";
	static readonly QUIET = "quiet";

	constructor(
		readonly kept: ReadonlyMap<string, string>,
		readonly cursor: string,
	) {}

	/** Reads a cursor Subako handed back. One this SDK did not write is the package's own, with nothing kept. */
	static read(cursor: string): Held {
		if (cursor.startsWith(Held.MARK)) {
			const rest = cursor.slice(Held.MARK.length);
			const colon = rest.indexOf(":");
			if (colon !== -1) {
				const kept = Held.parseKept(rest.slice(0, colon));
				if (kept !== undefined) return new Held(kept, rest.slice(colon + 1));
			}
		}
		return held(cursor);
	}

	/** What `;name=value;name=value` keeps; `undefined` where it is not spelled so. */
	private static parseKept(spelled: string): Map<string, string> | undefined {
		if (!spelled.startsWith(";")) return spelled === "" ? new Map() : undefined;
		const kept = new Map<string, string>();
		for (const pair of spelled.slice(1).split(";")) {
			const equals = pair.indexOf("=");
			if (equals === -1) return undefined;
			const name = unescaped(pair.slice(0, equals));
			const value = unescaped(pair.slice(equals + 1));
			if (name === undefined || value === undefined) return undefined;
			kept.set(name, value);
		}
		return kept;
	}

	/** How many polls in a row have found nothing; none where no count is kept, or what is kept is no count. */
	quiet(): number {
		const quiet = this.kept.get(Held.QUIET);
		if (quiet === undefined || !/^\+?[0-9]+$/.test(quiet)) return 0;
		const count = Number(quiet);
		return count <= U32_MAX ? count : 0;
	}

	withQuiet(quiet: number): Held {
		return new Held(new Map([...this.kept, [Held.QUIET, String(quiet)]]), this.cursor);
	}

	toString(): string {
		const names = [...this.kept.keys()].sort(byBytes);
		const kept = names.map((name) => `;${escaped(name)}=${escaped(this.kept.get(name)!)}`).join("");
		return `${Held.MARK}${kept}:${this.cursor}`;
	}
}

/** The package's own cursor, with nothing kept beside it. */
function held(cursor: string): Held {
	return new Held(new Map(), cursor);
}

const encoder = new TextEncoder();

/** Orders names by their UTF-8 bytes, as the Rust SDK's `BTreeMap` does. */
function byBytes(a: string, b: string): number {
	const [x, y] = [encoder.encode(a), encoder.encode(b)];
	for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
	return x.length - y.length;
}

function escaped(text: string): string {
	return text.replaceAll("%", "%25").replaceAll(";", "%3B").replaceAll(":", "%3A").replaceAll("=", "%3D");
}

const UNESCAPED: Record<string, string> = { "25": "%", "3B": ";", "3A": ":", "3D": "=" };

/** What `escaped` spelled; `undefined` for a `%` it would not have written. */
function unescaped(text: string): string | undefined {
	const [first, ...parts] = text.split("%");
	let plain = first ?? "";
	for (const part of parts) {
		const char = UNESCAPED[part.slice(0, 2)];
		if (char === undefined || part.length < 2) return undefined;
		plain += char + part.slice(2);
	}
	return plain;
}

/** `at` as an RFC 3339 timestamp in UTC, to the second. A clock before 1970 reads as 1970. */
export function rfc3339(at: Date): string {
	const seconds = Math.max(0, Math.floor(at.getTime() / 1000));
	return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}
