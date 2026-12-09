import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import CDP from "../cdp.js";
import { withCdpCommandTimeout } from "../../../packages/browser-service/src/guardedCdp.js";
import {
	CHAT_CDP_SELECTORS,
	chatDom,
	findChatTurns,
	inspectChatTurns,
	type ChatPage,
	type ChatSnapshot,
	type ChatTurnStructure,
} from "./chatCdp.js";
import { dispatchComposerEnter } from "./domEvents.js";

const CHATGPT = "https://chatgpt.com";
const HOST = "127.0.0.1";

export type ChatTarget = "current" | "new" | URL;

type CommandFailure =
	| "invalid_target"
	| "invalid_port"
	| "invalid_prompt"
	| "invalid_receipt"
	| "target_not_found"
	| "ambiguous_target"
	| "target_unavailable"
	| "connection_failed";

export class ChatCdpCommandError extends Error {
	constructor(
		readonly reason: CommandFailure,
		message: string,
	) {
		super(message);
	}
}

export function parseChatTarget(value: string): ChatTarget {
	if (value === "current" || value === "new") return value;
	const url = URL.parse(value);
	if (
		!url ||
		url.origin !== CHATGPT ||
		url.username ||
		url.password ||
		(!/^\/(?:g|dots)\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) &&
			!/^\/dots\/(?:[a-f0-9-]{36}|[a-f0-9]{32})~[a-f0-9]{32}\/?$/i.test(url.pathname))
	) {
		throw new ChatCdpCommandError("invalid_target", "Expected a ChatGPT GPT URL.");
	}
	return new URL(url.pathname, CHATGPT);
}

export function parseChatCdpPort(value = process.env.CHAT_CDP_PORT ?? "9333"): number {
	if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65_535) {
		throw new ChatCdpCommandError("invalid_port", "Expected a loopback CDP port from 1 to 65535.");
	}
	return Number(value);
}

function isChatPage(url: string): boolean {
	try {
		return new URL(url).origin === CHATGPT;
	} catch {
		return false;
	}
}

function pageExpression(body: string, scanner = chatDom.toString()): string {
	return `(() => {
		if (location.origin !== ${JSON.stringify(CHATGPT)}) throw Error("ChatGPT target changed");
		const identity = String(performance.timeOrigin);
		const __name = (value) => value;
		const visible = (node) => {
			const rect = node.getBoundingClientRect();
			const style = getComputedStyle(node);
			return rect.width > 0 && rect.height > 0 && style.visibility === "visible" &&
				style.display !== "none" && !node.closest("[hidden], [inert], [aria-hidden=true]");
		};
		const dom = (${scanner})(document, visible, ${JSON.stringify(CHAT_CDP_SELECTORS)},
			location.pathname.startsWith("/dots/"), (${findChatTurns.toString()}));
		${body}
	})()`;
}

/** Attach to a single existing page. Releasing the client only disconnects its socket. */
export async function withChatCdpPage<T>(
	options: { port: number; target: ChatTarget; tabId?: string },
	use: (page: ChatPage & { inspect(): Promise<ChatTurnStructure[]> }, tabId: string) => Promise<T>,
): Promise<T> {
	const endpoint = { host: HOST, port: parseChatCdpPort(String(options.port)) };
	const tabs = await CDP.List(endpoint).catch(() => {
		throw new ChatCdpCommandError("connection_failed", "Could not list loopback CDP targets.");
	});
	const targets = tabs.filter(
		(tab) =>
			tab.type === "page" && isChatPage(tab.url) && (!options.tabId || tab.id === options.tabId),
	);
	if (targets.length !== 1)
		throw new ChatCdpCommandError(
			targets.length ? "ambiguous_target" : "target_not_found",
			"Expected exactly one ChatGPT page. Choose its ID with --tab.",
		);
	const tab = targets[0];
	// Build the socket URL from the validated loopback endpoint. Never follow an advertised remote host.
	const socket = new URL(tab.webSocketDebuggerUrl);
	if (!/^[A-Za-z0-9_-]+$/.test(tab.id) || socket.pathname !== `/devtools/page/${tab.id}`)
		throw new ChatCdpCommandError("target_unavailable", "Unexpected CDP page socket.");
	const client = await CDP({
		...endpoint,
		local: true,
		target: `ws://${HOST}:${endpoint.port}${socket.pathname}`,
	}).catch(() => {
		throw new ChatCdpCommandError("connection_failed", "Could not attach to the selected page.");
	});
	const command = <R>(effect: () => Promise<R>) =>
		withCdpCommandTimeout(
			client,
			{ timeoutMs: 10_000, timeoutMessage: "Chat page command timed out." },
			effect,
		);
	const evaluate = async <R>(body: string, scanner?: string): Promise<R> => {
		const result = await command(() =>
			client.Runtime.evaluate({
				expression: pageExpression(body, scanner),
				returnByValue: true,
			}),
		);
		if (result.exceptionDetails || result.result.value === undefined)
			throw new ChatCdpCommandError("target_unavailable", "Chat page evaluation failed.");
		return result.result.value as R;
	};
	const page: ChatPage & { inspect(): Promise<ChatTurnStructure[]> } = {
		inspect: () => evaluate("return dom;", inspectChatTurns.toString()),
		observe: () => evaluate<ChatSnapshot>("return { ...dom.snapshot, document: identity };"),
		type: async (prompt, identity, onInsert) => {
			await evaluate(`
				if (identity !== ${JSON.stringify(identity)} || !dom.composer || dom.snapshot.composer !== "" || dom.snapshot.busy) {
					throw Error("Composer changed");
				}
				dom.composer.focus();
				if (document.activeElement !== dom.composer) throw Error("Composer is not focused");
				return true;
			`);
			await command(() => {
				onInsert();
				return client.Input.insertText({ text: prompt });
			});
		},
		clearPrompt: (prompt, originalDocument) => evaluate<boolean>(`
			const editor = dom.composer;
			if (identity !== ${JSON.stringify(originalDocument)} || !editor ||
				dom.snapshot.composer !== ${JSON.stringify(prompt)}) return false;
			if (editor.tagName === "TEXTAREA") {
				Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor, "");
			} else {
				if (!editor.isContentEditable && editor.getAttribute("contenteditable") !== "true") return false;
				editor.textContent = "";
			}
			editor.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "deleteContentBackward" }));
			return editor.tagName === "TEXTAREA" ? editor.value === "" : editor.textContent === "";
		`),
		dispatch: async (action, prompt, baseline) => {
			const newest = baseline.users.at(-1);
			const userChanged = baseline.dots
				? `dom.snapshot.users.at(-1)?.key !== ${JSON.stringify(newest?.key)} ||
					dom.snapshot.users.at(-1)?.text !== ${JSON.stringify(newest?.text)}`
				: `JSON.stringify(dom.snapshot.users) !== ${JSON.stringify(JSON.stringify(baseline.users))}`;
			await evaluate(`
				if (identity !== ${JSON.stringify(baseline.document)} || dom.action !== ${JSON.stringify(action)} ||
					dom.snapshot.composer !== ${JSON.stringify(prompt)} || dom.snapshot.busy ||
					dom.snapshot.dots !== ${baseline.dots} || (${userChanged})) {
					throw Error("Send evidence changed");
				}
				${
					action === "click"
						? `
					dom.send.click();
					return true;
				`
						: `
					if (dom.snapshot.visibility !== "visible" || document.activeElement !== dom.composer) {
						throw Error("Composer cannot receive Enter");
					}
					return true;
				`
				}
			`);
			if (action === "enter") {
				await dispatchComposerEnter({
					dispatchKeyEvent: (event) => command(() => client.Input.dispatchKeyEvent(event)),
				});
			}
		},
		screenshot: async () => {
			await evaluate("return true;", "() => null");
			const { data } = await command(() => client.Page.captureScreenshot({ format: "png" }));
			const path = join(await mkdtemp(join(tmpdir(), "chat-cdp-")), "page.png");
			await writeFile(path, Buffer.from(data, "base64"), { mode: 0o600 });
			return path;
		},
	};
	try {
		await evaluate("return true;", "() => null");
		if (options.target !== "current") {
			const expected =
				options.target === "new"
					? new URL("/", CHATGPT)
					: (parseChatTarget(options.target.href) as URL);
			const atExpectedPath = `location.pathname.replace(/\\/$/, "") === ${JSON.stringify(expected.pathname.replace(/\/$/, ""))}`;
			if (
				options.target !== "new" &&
				(await evaluate<boolean>(`return ${atExpectedPath};`, "() => null"))
			) {
				return await use(page, tab.id);
			}
			const previous = await page.observe();
			const result = await command(() => client.Page.navigate({ url: expected.href }));
			if (result.errorText || !result.loaderId)
				throw new ChatCdpCommandError(
					"target_unavailable",
					"Could not navigate the selected chat tab.",
				);
			const deadline = performance.now() + 15_000;
			let ready = false;
			while (performance.now() < deadline) {
				try {
					ready = await evaluate<boolean>(`
						return identity !== ${JSON.stringify(previous.document)} &&
							${atExpectedPath} && dom.snapshot.composer !== null;
					`);
				} catch {
					// The old document can disappear before the new one can be observed.
				}
				if (ready) break;
				await delay(250);
			}
			if (!ready)
				throw new ChatCdpCommandError(
					"target_unavailable",
					"The requested ChatGPT composer did not become available.",
				);
		}
		return await use(page, tab.id);
	} finally {
		await client.close().catch(() => undefined);
	}
}
