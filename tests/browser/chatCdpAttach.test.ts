import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { assert, beforeEach, expect, test, vi } from "vitest";
import { sendChat } from "../../src/browser/actions/chatCdp.js";
import {
	parseChatCdpPort,
	parseChatTarget,
	withChatCdpPage,
} from "../../src/browser/actions/chatCdpAttach.js";

const cdp = vi.hoisted(() => ({ attach: vi.fn(), list: vi.fn() }));
vi.mock("../../src/browser/cdp.js", () => ({
	// biome-ignore lint/style/useNamingConvention: CDP library API property.
	default: Object.assign(cdp.attach, { List: cdp.list }),
}));

const tab = {
	type: "page",
	url: "https://chatgpt.com/",
	id: "retained",
	webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/retained",
};

beforeEach(() => {
	vi.resetAllMocks();
	cdp.list.mockResolvedValue([tab]);
});

test("ambiguous retained pages fail before making the attach call", async () => {
	cdp.list.mockResolvedValue([tab, { ...tab, id: "other" }]);
	await expect(withChatCdpPage({ port: 9333, target: "current" }, vi.fn())).rejects.toThrow(
		/exactly one/,
	);
	expect(cdp.attach).not.toHaveBeenCalled();
});

test.each([
	{ urlTarget: false, hidden: false },
	{ urlTarget: true, hidden: false },
	{ urlTarget: false, hidden: true },
])("the attach adapter dispatches once ($urlTarget URL target, $hidden hidden)", async ({ urlTarget, hidden }) => {
	const url = urlTarget
		? "https://chatgpt.com/dots/12345678-1234-4abc-9def-123456789abc~fedcba9876543210fedcba9876543210"
		: tab.url;
	cdp.list.mockResolvedValue([{ ...tab, url }]);
	const { document, window } = parseHTML(
		readFileSync(new URL("../fixtures/chat-cdp/current.html", import.meta.url), "utf8"),
	);
	const composer = document.querySelector<HTMLElement>('[role="textbox"]');
	const conversation = document.querySelector("main");
	assert(composer && conversation);
	const visibility = hidden ? "hidden" : "visible";
	Object.defineProperty(document, "visibilityState", { value: visibility });
	let directClicks = 0;
	const submit = () => {
		composer.textContent = "";
		conversation.innerHTML =
			'<section data-turn-key="sent"><div data-user-message-bubble="true">Reply OK</div></section>';
		const bubble = conversation.querySelector("[data-user-message-bubble]");
		assert(bubble);
		Object.defineProperty(bubble, "getBoundingClientRect", {
			value: () => ({ width: 10, height: 10 }),
		});
	};
	if (hidden) {
		const send = document.createElement("button");
		send.setAttribute("aria-label", "Send");
		// Synthetic mouse events have no submit handler in the hidden fixture.
		send.click = () => {
			directClicks++;
			submit();
		};
		composer.parentElement?.append(send);
	}
	if (urlTarget) {
		conversation.innerHTML =
			'<section data-turn-key="old"><div data-user-message-bubble="true">Old</div></section>' +
			'<section data-turn-key="latest"><div data-user-message-bubble="true">Latest</div></section>';
	}
	composer.focus = () => {
		Object.defineProperty(document, "activeElement", { value: composer });
	};
	const close = vi.fn().mockResolvedValue(undefined);
	const bringToFront = vi.fn();
	const navigate = vi.fn().mockResolvedValue({ errorText: "The already-open page was reloaded" });
	const events: string[] = [];
	cdp.attach.mockResolvedValue({
		close,
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Page: { navigate, bringToFront },
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Runtime: {
			evaluate: async ({ expression }: { expression: string }) => {
				if (urlTarget && expression.includes("Send evidence changed")) {
					conversation.querySelector('[data-turn-key="old"]')?.remove();
				}
				return {
					result: {
						value: runInNewContext(expression, {
							document,
							window,
							// biome-ignore lint/style/useNamingConvention: DOM constructor name.
							EventTarget: window.EventTarget,
							// biome-ignore lint/style/useNamingConvention: DOM constructor name.
							Element: window.Element,
							// biome-ignore lint/style/useNamingConvention: DOM constructor name.
							MouseEvent: window.Event,
							location: new URL(url),
							performance: { timeOrigin: 123 },
							getComputedStyle: () => ({ visibility: "visible", display: "block" }),
						}),
					},
				};
			},
		},
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Input: {
			insertText: async ({ text }: { text: string }) => {
				composer.textContent = text;
			},
			dispatchKeyEvent: async ({ type }: { type: string }) => {
				events.push(type);
				if (!hidden && type === "keyDown") submit();
			},
		},
	});
	for (const node of document.querySelectorAll("*")) {
		Object.defineProperty(node, "getBoundingClientRect", {
			value: () => ({ width: 10, height: 10 }),
		});
	}
	let elapsed = 0;
	const trace = vi.fn();
	const result = await withChatCdpPage(
		{ port: 9333, target: urlTarget ? parseChatTarget(url) : "current" },
		(page) =>
			sendChat(page, "Reply OK", {
				now: () => elapsed,
				pause: async () => {
					elapsed += 250;
				},
				timeoutMs: 500,
				trace,
			}),
	);
	expect(result).toMatchObject({
		state: "sent",
		userKey: "sent",
		action: hidden ? "click" : "enter",
		visibility,
	});
	expect(trace).toHaveBeenCalledWith("send_ready", visibility);
	expect(cdp.list).toHaveBeenCalledWith({ host: "127.0.0.1", port: 9333 });
	expect(cdp.attach).toHaveBeenCalledWith({
		host: "127.0.0.1",
		port: 9333,
		local: true,
		target: tab.webSocketDebuggerUrl,
	});
	expect(events).toEqual(hidden ? [] : ["keyDown", "keyUp"]);
	expect(directClicks).toBe(hidden ? 1 : 0);
	expect(close).toHaveBeenCalledOnce();
	expect(navigate).not.toHaveBeenCalled();
	expect(bringToFront).not.toHaveBeenCalled();
});

test("port configuration and GPT target input are constrained", () => {
	vi.stubEnv("CHAT_CDP_PORT", "9433");
	try {
		expect(parseChatCdpPort()).toBe(9433);
		expect(parseChatCdpPort("9333")).toBe(9333);
		expect(() => parseChatCdpPort("9333/path")).toThrow();
		expect(() => parseChatTarget("https://chatgpt.com.example/g/test")).toThrow();
		expect(parseChatTarget("https://chatgpt.com/dots/derpy")).toEqual(
			new URL("https://chatgpt.com/dots/derpy"),
		);
		expect(parseChatTarget("https://chatgpt.com/g/g-123?source=fixture")).toEqual(
			new URL("https://chatgpt.com/g/g-123"),
		);
	} finally {
		vi.unstubAllEnvs();
	}
});

test("inspect reads only known turn key attributes and text-node counts", async () => {
	const { document } = parseHTML(`
		<main role="region" aria-label="Conversation">
			<section data-turn-key="shared" title="PRIVATE_TITLE">
				<div data-user-message-bubble="true">PRIVATE_PROMPT</div>
				<div data-response-body="reply"><p>PRIVATE_REPLY</p><p>PRIVATE_TAIL</p></div>
			</section>
		</main>`);
	for (const node of document.querySelectorAll("*")) {
		Object.defineProperty(node, "getBoundingClientRect", {
			value: () => ({ width: 10, height: 10 }),
		});
	}
	const close = vi.fn().mockResolvedValue(undefined);
	const client = {
		close,
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Runtime: {
			evaluate: async ({ expression }: { expression: string }) => ({
				result: {
					value: runInNewContext(expression, {
						document,
						location: new URL(tab.url),
						performance: { timeOrigin: 123 },
						getComputedStyle: () => ({ visibility: "visible", display: "block" }),
					}),
				},
			}),
		},
	};
	cdp.attach.mockResolvedValue(client);
	const structure = await withChatCdpPage({ port: 9333, target: "current" }, (page) =>
		page.inspect(),
	);
	expect(structure).toEqual([
		{ role: "user", keys: [{ name: "data-turn-key", value: "shared" }], textNodeCount: 1 },
		{
			role: "assistant",
			keys: [
				{ name: "data-response-body", value: "reply" },
				{ name: "data-turn-key", value: "shared" },
			],
			textNodeCount: 2,
		},
	]);
	expect(JSON.stringify(structure)).not.toContain("PRIVATE_");
	expect(close).toHaveBeenCalledOnce();
});

test("accepts the exact paired 32-hex Derpy URL shape", () => {
	const url =
		"https://chatgpt.com/dots/0123456789abcdef0123456789abcdef~fedcba9876543210fedcba9876543210";
	expect(parseChatTarget(url)).toEqual(new URL(url));
	expect(() => parseChatTarget(url.replace("/dots/", "/g/"))).toThrow();
});

test("inspect recognizes Derpy's sender-labelled message wrappers without outputting their text", async () => {
	const url =
		"https://chatgpt.com/dots/0123456789abcdef0123456789abcdef~fedcba9876543210fedcba9876543210";
	const { document } = parseHTML(
		readFileSync(new URL("../fixtures/chat-cdp/derpy-sender.html", import.meta.url), "utf8"),
	);
	for (const node of document.querySelectorAll("*")) {
		node.removeAttribute("hidden");
		Object.defineProperty(node, "getBoundingClientRect", {
			value: () => ({ width: 10, height: 10 }),
		});
	}
	cdp.list.mockResolvedValue([{ ...tab, url }]);
	cdp.attach.mockResolvedValue({
		close: vi.fn().mockResolvedValue(undefined),
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Runtime: {
			evaluate: async ({ expression }: { expression: string }) => ({
				result: {
					value: runInNewContext(expression, {
						document,
						location: new URL(url),
						performance: { timeOrigin: 123 },
						getComputedStyle: () => ({ visibility: "visible", display: "block" }),
					}),
				},
			}),
		},
	});
	const structure = await withChatCdpPage({ port: 9333, target: "current" }, (page) =>
		page.inspect(),
	);
	expect(structure.map(({ role, keys }) => ({ role, keys }))).toEqual([
		{
			role: "user",
			keys: [{ name: "data-message-id", value: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa~bbbbbb" }],
		},
		{
			role: "assistant",
			keys: [{ name: "data-message-id", value: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa~bbbbbb" }],
		},
	]);
	expect(JSON.stringify(structure)).not.toMatch(/Reply OK|Derpy/);
});

test("invalid target yields a closed CLI failure and a text-free trace before attaching", () => {
	const result = spawnSync(
		process.execPath,
		[
			"--import",
			"tsx",
			"bin/chat-cdp.ts",
			"send",
			"--trace",
			"--target",
			"not-a-gpt-url",
			"--prompt-file",
			"missing-fixture.txt",
		],
		{ encoding: "utf8" },
	);
	expect(result.status).toBe(1);
	expect(JSON.parse(result.stdout)).toEqual({
		state: "failed",
		reason: "invalid_target",
		screenshotPath: null,
		composer_left_text: false,
		cleared: false,
		visibility: null,
	});
	const trace = result.stderr.trim().split("\n").map((line) => JSON.parse(line));
	expect(trace.map(({ stage }) => stage)).toEqual(["validating", "invalid_target", "failed"]);
	for (const event of trace) {
		expect(Object.keys(event).sort()).toEqual(["stage", "timestamp"]);
		expect(new Date(event.timestamp).toISOString()).toBe(event.timestamp);
	}
});

test("accepts a dashed UUID paired with a 32-hex Derpy ID", () => {
	const url =
		"https://chatgpt.com/dots/12345678-1234-4abc-9def-123456789abc~fedcba9876543210fedcba9876543210";
	expect(parseChatTarget(url)).toEqual(new URL(url));
	expect(() => parseChatTarget(url.replace("/dots/", "/g/"))).toThrow();
});

test.each([
	{ since: "latest", expected: { turns: [], cursor: "second" }, status: undefined },
	{
		since: "hidden",
		expected: { state: "failed", reason: "cursor_unavailable" },
		status: 1,
	},
])("turns CLI attaches only to the explicit tab for --since $since", async ({
	since,
	expected,
	status,
}) => {
	const url =
		"https://chatgpt.com/dots/0123456789abcdef0123456789abcdef~fedcba9876543210fedcba9876543210";
	const { document } = parseHTML(
		readFileSync(new URL("../fixtures/chat-cdp/derpy-turns.html", import.meta.url), "utf8"),
	);
	for (const node of document.querySelectorAll("*")) {
		Object.defineProperty(node, "getBoundingClientRect", {
			value: () => ({ width: 10, height: 10 }),
		});
	}
	cdp.list.mockResolvedValue([
		tab,
		{
			...tab,
			id: "selected",
			url,
			webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/selected",
		},
	]);
	const close = vi.fn().mockResolvedValue(undefined);
	const evaluate = vi.fn(async ({ expression }: { expression: string }) => ({
		result: {
			value: runInNewContext(expression, {
				document,
				location: new URL(url),
				performance: { timeOrigin: 123 },
				getComputedStyle: () => ({ visibility: "visible", display: "block" }),
			}),
		},
	}));
	const navigate = vi.fn();
	const captureScreenshot = vi.fn();
	const insertText = vi.fn();
	const dispatchKeyEvent = vi.fn();
	cdp.attach.mockResolvedValue({
		close,
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Runtime: { evaluate },
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Page: { navigate, captureScreenshot },
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Input: { insertText, dispatchKeyEvent },
	});
	const originalArgv = process.argv;
	const originalExitCode = process.exitCode;
	const output = vi.spyOn(console, "log").mockImplementation(() => {});
	try {
		vi.resetModules();
		process.argv = [
			"node",
			"chat-cdp",
			"turns",
			"--tab",
			"selected",
			"--since",
			since,
			"--role",
			"assistant",
		];
		process.exitCode = undefined;
		await import("../../bin/chat-cdp.js");
		expect(output).toHaveBeenCalledExactlyOnceWith(JSON.stringify(expected));
		expect(process.exitCode).toBe(status);
		expect(cdp.attach).toHaveBeenCalledExactlyOnceWith({
			host: "127.0.0.1",
			port: 9333,
			local: true,
			target: "ws://127.0.0.1:9333/devtools/page/selected",
		});
		expect(evaluate).toHaveBeenCalled();
		expect(close).toHaveBeenCalledOnce();
		expect(navigate).not.toHaveBeenCalled();
		expect(captureScreenshot).not.toHaveBeenCalled();
		expect(insertText).not.toHaveBeenCalled();
		expect(dispatchKeyEvent).not.toHaveBeenCalled();
	} finally {
		process.argv = originalArgv;
		process.exitCode = originalExitCode;
		output.mockRestore();
	}
});

test.each([
	"unchanged",
	"edited",
	"new document",
])("cleanup checks the visible draft at mutation time (%s)", async (change) => {
	const { document, window } = parseHTML(
		readFileSync(new URL("../fixtures/chat-cdp/derpy-sender.html", import.meta.url), "utf8"),
	);
	const composer = document.querySelector<HTMLElement>('[role="textbox"]');
	const button = document.querySelector("button");
	assert(composer && button);
	button.setAttribute("disabled", "");
	composer.focus = () => {
		Object.defineProperty(document, "activeElement", { value: composer, configurable: true });
	};
	for (const node of document.querySelectorAll("*")) {
		Object.defineProperty(node, "getBoundingClientRect", {
			value: () => ({ width: 10, height: 10 }),
		});
	}
	const onInput = vi.fn();
	composer.addEventListener("input", onInput);
	let elapsed = 0;
	let changePending = change !== "unchanged";
	let timeOrigin = 123;
	const evaluate = vi.fn(({ expression }: { expression: string }) => {
		// The first page command after the deadline is the conditional mutation.
		if (changePending && elapsed >= 30_000) {
			if (change === "edited") composer.textContent = "Changed draft";
			if (change === "new document") timeOrigin++;
			changePending = false;
		}
		return {
			result: {
				value: runInNewContext(expression, {
					document,
					window,
					location: new URL(tab.url),
					performance: { timeOrigin },
					getComputedStyle: () => ({ visibility: "visible", display: "block" }),
					// biome-ignore lint/style/useNamingConvention: Browser global in the fixture context.
					InputEvent: window.Event,
				}),
			},
		};
	});
	const dispatchKeyEvent = vi.fn();
	cdp.attach.mockResolvedValue({
		close: vi.fn().mockResolvedValue(undefined),
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Runtime: { evaluate },
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Input: {
			insertText: async ({ text }: { text: string }) => {
				composer.textContent = text;
			},
			dispatchKeyEvent,
		},
	});
	const result = await withChatCdpPage({ port: 9333, target: "current" }, (page) =>
		sendChat(page, "Reply OK", {
			now: () => elapsed,
			pause: async () => {
				elapsed += 250;
			},
		}),
	);

	expect(result).toMatchObject({
		state: "failed",
		reason: "send_not_ready",
		composer_left_text: change !== "unchanged",
		cleared: change === "unchanged",
	});
	expect(composer.textContent).toBe(
		{ unchanged: "", edited: "Changed draft", "new document": "Reply OK" }[change],
	);
	expect(onInput).toHaveBeenCalledTimes(change === "unchanged" ? 1 : 0);
	expect(dispatchKeyEvent).not.toHaveBeenCalled();
});
