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

test("the attach adapter evaluates the actual page expression and dispatches one Enter sequence", async () => {
	const { document, window } = parseHTML(
		readFileSync(new URL("../fixtures/chat-cdp/current.html", import.meta.url), "utf8"),
	);
	const composer = document.querySelector<HTMLElement>('[role="textbox"]');
	const conversation = document.querySelector("main");
	assert(composer && conversation);
	composer.focus = () => {
		Object.defineProperty(document, "activeElement", { value: composer });
	};
	const close = vi.fn().mockResolvedValue(undefined);
	const events: string[] = [];
	cdp.attach.mockResolvedValue({
		close,
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Runtime: {
			evaluate: async ({ expression }: { expression: string }) => ({
				result: {
					value: runInNewContext(expression, {
						document,
						window,
						location: new URL(tab.url),
						performance: { timeOrigin: 123 },
						getComputedStyle: () => ({ visibility: "visible", display: "block" }),
					}),
				},
			}),
		},
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Input: {
			insertText: async ({ text }: { text: string }) => {
				composer.textContent = text;
			},
			dispatchKeyEvent: async ({ type }: { type: string }) => {
				events.push(type);
				if (type === "keyDown") {
					composer.textContent = "";
					conversation.innerHTML =
						'<section data-turn-key="sent"><div data-user-message-bubble="true">Reply OK</div></section>';
					Object.defineProperty(
						conversation.querySelector("[data-user-message-bubble]"),
						"getBoundingClientRect",
						{
							value: () => ({ width: 10, height: 10 }),
						},
					);
				}
			},
		},
	});
	for (const node of document.querySelectorAll("*")) {
		Object.defineProperty(node, "getBoundingClientRect", {
			value: () => ({ width: 10, height: 10 }),
		});
	}
	const result = await withChatCdpPage({ port: 9333, target: "current" }, (page) =>
		sendChat(page, "Reply OK"),
	);
	expect(result).toMatchObject({ state: "sent", userKey: "sent" });
	expect(cdp.list).toHaveBeenCalledWith({ host: "127.0.0.1", port: 9333 });
	expect(cdp.attach).toHaveBeenCalledWith({
		host: "127.0.0.1",
		port: 9333,
		local: true,
		target: tab.webSocketDebuggerUrl,
	});
	expect(events).toEqual(["keyDown", "keyUp"]);
	expect(close).toHaveBeenCalledOnce();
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
