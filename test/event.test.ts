// The cases the Rust function SDK's `event.rs` tests, so the two answer alike.
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { backoffWait, type EventDefinition, event, Held, type Polled, rfc3339 } from "../src/event.js";

const watch = z.object({ repo: z.string().describe("owner/name") });

/** Issues numbered past the cursor, up to 12, two a poll. */
function issues(backoff?: EventDefinition<typeof watch, unknown>["backoff"]) {
	return event({
		name: "issue.opened",
		description: "A new issue is opened.",
		input: watch,
		backoff,
		start: ({ repo }) => {
			if (repo === "acme/gone") throw new Error("no such repository");
			return "10";
		},
		poll: (_, cursor) => {
			if (!/^[0-9]+$/.test(cursor)) throw new Error("no such cursor");
			const since = Number(cursor);
			const found = [];
			for (let number = since + 1; number <= 12 && found.length < 2; number++) {
				found.push({ id: `issue-${number}`, data: { number } });
			}
			const last = found.at(-1)?.data.number ?? since;
			const polled: Polled<{ number: number }> = { events: found, cursor: String(last) };
			return last < 12 ? { ...polled, more: true } : { ...polled, pollAgainInMs: 300_000 };
		},
	});
}

/** An event whose poll answers the cursor it is handed and reports nothing. */
const echo = event({
	name: "tick",
	description: "A tick.",
	input: watch,
	start: () => "",
	poll: (_, cursor) => ({ events: [], cursor }),
});

const nothing: Polled<never> = { events: [], cursor: "" };
const at = (seconds: number) => new Date(seconds * 1000);
const site = { repo: "acme/site" };

async function poll(e: ReturnType<typeof event>, cursor?: string, args: unknown = site, now = at(0)) {
	const polled = await e.poll(args, cursor, now);
	if ("error" in polled) throw new Error(`${polled.error}: ${polled.message}`);
	return polled;
}

describe("an event", () => {
	it("is listed with its arguments' schema and polling", () => {
		const listed = issues().listing() as Record<string, any>;
		expect(listed).toMatchObject({ name: "issue.opened", description: "A new issue is opened.", delivery: ["poll"] });
		expect(listed.inputSchema.required).toEqual(["repo"]);
	});

	it("starts from now and reports nothing on a poll with no cursor", async () => {
		expect(await poll(issues())).toEqual({
			events: [],
			cursor: "subako.cursor.v1;quiet=0:10",
			hasMore: false,
			truncated: false,
		});
	});

	it("reports what happened since the cursor", async () => {
		const polled = await poll(issues(), "10", site, at(86_400));
		expect(polled.events).toEqual([
			{ eventId: "issue-11", name: "issue.opened", timestamp: "1970-01-02T00:00:00Z", data: { number: 11 } },
			{ eventId: "issue-12", name: "issue.opened", timestamp: "1970-01-02T00:00:00Z", data: { number: 12 } },
		]);
		expect(polled.cursor).toBe("subako.cursor.v1;quiet=0:12");
		expect(polled.nextPollMs).toBe(300_000);
		expect(polled.hasMore).toBe(false);

		const earlier = await poll(issues(), "subako.cursor.v1;quiet=4:8");
		expect(earlier.cursor).toBe("subako.cursor.v1;quiet=0:10");
		expect(earlier.hasMore).toBe(true);
		expect(earlier.nextPollMs).toBeUndefined();

		// An event that does not back off still counts its quiet polls.
		const quiet = await poll(echo, "subako.cursor.v1;quiet=2:0");
		expect(quiet.cursor).toBe("subako.cursor.v1;quiet=3:0");
		expect(quiet.nextPollMs).toBeUndefined();
	});

	it("waits longer after each quiet poll when it backs off, unless the poll names a wait", async () => {
		const quietIssues = issues({ firstMs: 120_000, longestMs: 3_600_000 });
		const started = await poll(quietIssues);
		expect(started.cursor).toBe("subako.cursor.v1;quiet=0:10");
		expect(started.nextPollMs).toBeUndefined();
		const found = await poll(quietIssues, started.cursor);
		expect(found.events).toHaveLength(2);
		expect(found.cursor).toBe("subako.cursor.v1;quiet=0:12");
		const quiet = await poll(quietIssues, found.cursor);
		expect(quiet.cursor).toBe("subako.cursor.v1;quiet=1:12");
		expect(quiet.nextPollMs).toBe(300_000);
	});

	it("doubles its backoff from the first wait to the longest, and starts over when something happens", async () => {
		const ticks = event({
			name: "tick",
			description: "A tick.",
			input: watch,
			backoff: { firstMs: 120_000, longestMs: 600_000 },
			start: () => "idle",
			poll: (_, cursor) => ({ events: cursor === "new" ? [{ id: "t-1", data: 1 }] : [], cursor: "idle" }),
		});
		let cursor = "subako.cursor.v1;quiet=0:idle";
		const waits = [];
		for (let i = 0; i < 5; i++) {
			const polled = await poll(ticks, cursor);
			waits.push(polled.nextPollMs);
			cursor = polled.cursor;
		}
		expect(waits).toEqual([120_000, 240_000, 480_000, 600_000, 600_000]);
		expect(cursor).toBe("subako.cursor.v1;quiet=5:idle");

		const found = await poll(ticks, "subako.cursor.v1;quiet=5:new");
		expect(found.events).toHaveLength(1);
		expect(found.nextPollMs).toBeUndefined();
		expect(found.cursor).toBe("subako.cursor.v1;quiet=0:idle");
		expect((await poll(ticks, "subako.cursor.v1;quiet=4294967295:idle")).nextPollMs).toBe(600_000);
		expect((await poll(ticks, "subako.cursor.v1;quiet=4294967295:idle")).cursor).toBe(
			"subako.cursor.v1;quiet=4294967295:idle",
		);
	});

	it("reads a package's cursor back as it was written, whatever it holds", async () => {
		for (const cursor of [
			"12",
			"page:2:after",
			"subako.cursor.v1;quiet=7:inner",
			"subako.cursor.v1:",
			";quiet=9:",
			":",
			"",
			"行:1",
		]) {
			const written = new Held(new Map(), cursor).withQuiet(3);
			expect(Held.read(written.toString())).toEqual(written);
			expect((await poll(echo, written.toString())).cursor).toBe(`subako.cursor.v1;quiet=4:${cursor}`);
		}
		for (const cursor of [
			"10",
			"subako.cursor.v1",
			"subako.cursor.v10:x",
			"subako.cursor.v1;quiet:10",
			"subako.cursor.v1;quiet=1%zz:10",
			"subako.cursor.v1;qu%zzet=1:10",
			"subako.cursor.v1;quiet=1%2:10",
			"subako.cursor.v1quiet=1:10",
		]) {
			expect(Held.read(cursor)).toEqual(new Held(new Map(), cursor));
		}
		expect(Held.read("subako.cursor.v1;quiet=soon:10").quiet()).toBe(0);
		expect(Held.read("subako.cursor.v1:10").quiet()).toBe(0);

		// A longest wait shorter than the first is the first.
		expect(backoffWait({ firstMs: 120_000, longestMs: 1_000 }, 4)).toBe(120_000);
		expect(backoffWait({ firstMs: 120_000, longestMs: 1_000 }, 0)).toBeUndefined();
	});

	it("keeps what is kept beside a cursor by name, past what does not know it", async () => {
		const kept = new Map([
			["quiet", "2"],
			["a;b", "x=y:z"],
			["pct", "100%"],
			["empty", ""],
		]);
		const held = new Held(kept, "page:2");
		expect(held.toString()).toBe("subako.cursor.v1;a%3Bb=x%3Dy%3Az;empty=;pct=100%25;quiet=2:page:2");
		expect(Held.read(held.toString())).toEqual(held);

		expect(await issues().poll(site, held.toString(), at(0))).toEqual({ error: "failed", message: "no such cursor" });
		const read = Held.read((await poll(echo, held.toString())).cursor);
		expect(read.cursor).toBe("page:2");
		expect(read.quiet()).toBe(3);
		expect(read.kept.get("a;b")).toBe("x=y:z");
		expect(read.kept.size).toBe(kept.size);
	});

	it("keeps the time an occurrence names", async () => {
		const named = event({
			name: "tick",
			description: "A tick.",
			start: () => "0",
			poll: () => ({ events: [{ id: "t-1", data: 1, at: "2026-01-01T00:00:00Z" }], cursor: "1" }),
		});
		expect((await poll(named, "0", {})).events[0]!.timestamp).toBe("2026-01-01T00:00:00Z");
	});

	it("tells arguments it does not take apart from its own failures", async () => {
		const refused = (args: unknown, cursor?: string) => issues().poll(args, cursor, at(0));
		expect(await refused({})).toMatchObject({ error: "invalid-arguments", message: expect.stringContaining("repo") });
		expect(await refused({ repo: 7 }, "10")).toMatchObject({ error: "invalid-arguments" });
		expect(await refused({ repo: "acme/gone" })).toEqual({ error: "failed", message: "no such repository" });
		expect(await refused(site, "soon")).toEqual({ error: "failed", message: "no such cursor" });
	});

	it("fails a poll whose data is not JSON, or whose cursor is not a string", async () => {
		const broken = (polled: unknown) =>
			event({ name: "tick", description: "A tick.", start: () => "0", poll: () => polled as Polled<unknown> });
		expect(await broken({ events: [{ id: "t-1", data: 1n }], cursor: "1" }).poll({}, "0")).toMatchObject({
			error: "failed",
			message: expect.stringMatching(/^an event's data is not JSON/),
		});
		expect(await broken({ events: [{ id: "t-1", data: undefined }], cursor: "1" }).poll({}, "0")).toMatchObject({
			error: "failed",
		});
		expect(await broken({ events: [] }).poll({}, "0")).toEqual({
			error: "failed",
			message: "poll must answer a string cursor",
		});
		const unstarted = event({ name: "tick", description: "A tick.", start: () => 0 as never, poll: () => nothing });
		expect(await unstarted.poll({}, undefined)).toEqual({
			error: "failed",
			message: "start must answer a string cursor",
		});
	});

	it("refuses an input schema that is not an object", () => {
		expect(() =>
			event({ name: "x", description: "", input: z.string() as never, start: () => "", poll: () => nothing }),
		).toThrow(/object schema/);
	});
});

describe("a clock", () => {
	it("reads as a UTC timestamp to the second", () => {
		for (const [seconds, timestamp] of [
			[0, "1970-01-01T00:00:00Z"],
			[951_782_400, "2000-02-29T00:00:00Z"],
			[951_868_799, "2000-02-29T23:59:59Z"],
			[1_767_225_600, "2026-01-01T00:00:00Z"],
			[1_798_761_599, "2026-12-31T23:59:59Z"],
			[4_107_542_400, "2100-03-01T00:00:00Z"],
		] as const) {
			expect(rfc3339(at(seconds))).toBe(timestamp);
		}
		expect(rfc3339(new Date(1_500))).toBe("1970-01-01T00:00:01Z");
		expect(rfc3339(at(-1))).toBe("1970-01-01T00:00:00Z");
	});
});
