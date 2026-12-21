# @subako-ai/function-sdk

Write Subako function packages in TypeScript. Each tool becomes a function an agent can call.

```ts
import { serve, tool } from "@subako-ai/function-sdk";
import { z } from "zod";

const repo = tool({
	name: "repo",
	description: "A GitHub repository's stars.",
	input: z.object({ owner: z.string(), repo: z.string() }),
	output: z.object({ stars: z.number() }),
	run: async ({ owner, repo }) => {
		const found = await (await fetch(`https://api.github.com/repos/${owner}/${repo}`)).json();
		return { stars: found.stargazers_count };
	},
});

serve([repo]);
```

- Schemas are any [Standard Schema](https://standardschema.dev) that also emits JSON Schema (zod 4, and others), or a plain JSON Schema.
- `fetch` goes through the worker, which applies the function's network and credentials. `http.request` also sends and saves volume files.
- `answer(value).withImageFile(path)` shows the model an image from `/volume`; `fs` reads and writes files.
- For TypeScript, `"lib": ["ES2023"], "types": ["@subako-ai/function-sdk/env"]` declares exactly the globals the runtime provides, so DOM and Node APIs are type errors.
- Prefer the official MCP SDK? `serveMcp` from `@subako-ai/function-sdk/mcp` serves an `McpServer`.

## Events

A package can also tell a session when something happens, with nobody calling a tool: it offers events in MCP's [Events extension](https://modelcontextprotocol.io/extensions/events/overview), and an agent that is allowed to subscribes its session to one.

```ts
import { event, serve } from "@subako-ai/function-sdk";

const issueOpened = event({
	name: "issue.opened",
	description: "A new issue is opened in the repository.",
	input: z.object({ repo: z.string().describe("owner/name") }),
	// Where a subscription starts: the newest issue there is now.
	start: async ({ repo }) => String(await latestIssue(repo)),
	// The issues opened since the one `cursor` names.
	poll: async ({ repo }, cursor) => {
		const found = await issuesAfter(repo, Number(cursor));
		return {
			events: found.map((number) => ({ id: `issue-${number}`, data: { number } })),
			cursor: String(found.at(-1) ?? cursor),
		};
	},
	// Optional: wait 2 minutes after a poll that finds nothing, doubling up to an hour.
	backoff: { firstMs: 120_000, longestMs: 3_600_000 },
});

serve([repo], { events: [issueOpened] });
```

- Subako runs `start` once when a session subscribes and keeps the cursor it answers, so a subscription never replays what happened before it. From then on it runs `poll` with the cursor the run before answered, a minute after it unless the package asks for longer with `pollAgainInMs` or `backoff`.
- The cursor is all a poll keeps: no volume is mounted. An occurrence's `id` must be the same every time it is reported, since a poll whose answer was lost is asked again from the same cursor. `at` (RFC 3339) says when it happened; left out, it is when the poll ran.
- Either function runs for 20 seconds at most, and a poll reports at most 20 occurrences; with more waiting, report 20 and the cursor after them with `more: true`.
- A thrown error from `poll` fails that poll, which is asked again later with the same cursor. From `start`, or arguments the schema refuses, it refuses the subscription, and the agent reads its message.
- Every poll is charged, and a subscription goes on until it is ended, so an event that can wait longer between polls should say so.
- With the official MCP SDK, pass the events to `serveMcp(create, { events })`: it answers them beside the server.

## Building and uploading

Put a `subako-package.json` (`{"abi": 1, "name": ..., "description": ...}`) beside `src/index.ts`, then:

```sh
npx @subako-ai/function-sdk build   # writes dist/
npx @subako-ai/function-sdk pack    # packs dist/ into <name>.tar.gz
subako function create <name>.tar.gz   # or: subako function push <function-id> <name>.tar.gz
```

See [examples/github](examples/github) and [examples/github-mcp](examples/github-mcp).

## License

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or [MIT license](LICENSE-MIT) at your option.
