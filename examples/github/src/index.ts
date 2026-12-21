// A Subako function package that reads GitHub: a repository's stats, its open
// issues, and an owner's avatar, and tells a session when an issue is opened. Requests go through the worker, which
// attaches a GitHub token when the agent's grant holds one.
import { answer, event, http, serve, tool } from "@subako-ai/function-sdk";
import { z } from "zod";

/** The GitHub API's answer at `path`, or an error the model can act on. */
async function github(path: string): Promise<unknown> {
	const response = await fetch(`https://api.github.com${path}`, { headers: { accept: "application/vnd.github+json" } });
	if (response.status === 404) throw new Error(`GitHub has nothing at ${path}`);
	if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}`);
	return response.json();
}

interface Repository {
	full_name: string;
	description: string | null;
	stargazers_count: number;
	forks_count: number;
	open_issues_count: number;
	html_url: string;
}

const REPOSITORY_FIELDS = {
	owner: z.string().describe("the user or organization, e.g. microsoft"),
	repo: z.string().describe("the repository name, e.g. typescript"),
};

const repository = z.object(REPOSITORY_FIELDS);

const repo = tool({
	name: "repo",
	description: "A GitHub repository's description, stars, forks and open issue count.",
	input: repository,
	output: z.object({
		full_name: z.string(),
		description: z.string().nullable(),
		stars: z.number(),
		forks: z.number(),
		open_issues: z.number(),
		url: z.string(),
	}),
	run: async ({ owner, repo }) => {
		const found = (await github(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`)) as Repository;
		return {
			full_name: found.full_name,
			description: found.description,
			stars: found.stargazers_count,
			forks: found.forks_count,
			open_issues: found.open_issues_count,
			url: found.html_url,
		};
	},
});

const issues = tool({
	name: "issues",
	description: "A GitHub repository's open issues, newest first, optionally only those with a label.",
	input: repository.extend({
		label: z.string().optional().describe("only issues with this label"),
		limit: z.number().int().min(1).max(50).default(10).describe("how many to return"),
	}),
	output: z.object({
		issues: z.array(
			z.object({ number: z.number(), title: z.string(), author: z.string(), comments: z.number(), url: z.string() }),
		),
	}),
	run: async ({ owner, repo, label, limit }) => {
		const query = new URLSearchParams({ state: "open", per_page: String(limit) });
		if (label !== undefined) query.set("labels", label);
		const listed = (await github(
			`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${query}`,
		)) as {
			number: number;
			title: string;
			user: { login: string };
			comments: number;
			html_url: string;
			pull_request?: unknown;
		}[];
		return {
			// The issues API lists pull requests too.
			issues: listed
				.filter((issue) => issue.pull_request === undefined)
				.map((issue) => ({
					number: issue.number,
					title: issue.title,
					author: issue.user.login,
					comments: issue.comments,
					url: issue.html_url,
				})),
		};
	},
});

const avatar = tool({
	name: "avatar",
	description: "Show a GitHub user's or organization's avatar.",
	input: z.object({ owner: z.string().describe("the user or organization") }),
	output: z.object({ path: z.string(), bytes: z.number() }),
	run: async ({ owner }) => {
		// The image is binary, so the worker saves it to the volume rather than returning it.
		const path = `/volume/tmp/avatar-${encodeURIComponent(owner)}.png`;
		const response = await http.request({
			url: `https://github.com/${encodeURIComponent(owner)}.png?size=200`,
			saveTo: path,
		});
		if (response.status !== 200) throw new Error(`GitHub answered ${response.status} for ${owner}'s avatar`);
		return answer({ path, bytes: response.file?.bytes ?? 0 }).withImageFile(path);
	},
});

/**
 * Issues opened in a repository: a subscription starts at the newest issue
 * there is, and each poll reports those numbered past the cursor.
 */
const issueOpened = event({
	name: "issue.opened",
	description: "A new issue is opened in a GitHub repository.",
	input: z.object(REPOSITORY_FIELDS),
	// A quiet repository is polled every 2 minutes at first, then less often, up to hourly.
	backoff: { firstMs: 2 * 60_000, longestMs: 60 * 60_000 },
	start: async ({ owner, repo }) => String((await newestIssues(owner, repo))[0]?.number ?? 0),
	poll: async ({ owner, repo }, cursor) => {
		const since = Number(cursor);
		// Oldest first, so the cursor moves past each one reported.
		const opened = (await newestIssues(owner, repo)).filter((issue) => issue.number > since).reverse();
		return {
			events: opened.map((issue) => ({
				id: `${owner}/${repo}#${issue.number}`,
				data: { number: issue.number, title: issue.title, author: issue.user.login, url: issue.html_url },
				at: issue.created_at,
			})),
			cursor: String(opened.at(-1)?.number ?? since),
		};
	},
});

/** The 20 issues most recently opened, newest first, without pull requests. */
async function newestIssues(owner: string, repo: string): Promise<Issue[]> {
	const query = new URLSearchParams({ state: "all", sort: "created", direction: "desc", per_page: "20" });
	const listed = (await github(
		`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${query}`,
	)) as Issue[];
	return listed.filter((issue) => issue.pull_request === undefined);
}

interface Issue {
	number: number;
	title: string;
	user: { login: string };
	html_url: string;
	created_at?: string;
	pull_request?: unknown;
}

serve([repo, issues, avatar], { events: [issueOpened] });
