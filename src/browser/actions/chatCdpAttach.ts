import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import CDP from "../cdp.js";
import { withCdpCommandTimeout } from "../../../packages/browser-service/src/guardedCdp.js";
import {
	CHAT_CDP_PROVIDERS,
	type ChatCdpProvider,
	chatDom,
	findChatTurns,
	inspectChatTurns,
	type ChatPage,
	type ChatSnapshot,
	type ChatTurnStructure,
} from "./chatCdp.js";
import { dispatchComposerEnter } from "./domEvents.js";

const CHATGPT = CHAT_CDP_PROVIDERS.chatgpt.origin;
const CLAUDE = CHAT_CDP_PROVIDERS.claude.origin;
const CLAUDE_PATH = /^(?:\/new|\/chat\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i;
const SUPERHUMAN = CHAT_CDP_PROVIDERS.superhuman.origin;
const SUPERHUMAN_TASK = /^\/tasks\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/?$/i;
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
	const url = SUPERHUMAN_TASK.test(value) ? new URL(value, SUPERHUMAN) : URL.parse(value);
	if (url && !url.username && !url.password) {
		const chatgptPath = /^\/(?:g|dots)\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) ||
			/^\/dots\/(?:[a-f0-9-]{36}|[a-f0-9]{32})~[a-f0-9]{32}\/?$/i.test(url.pathname);
		if ((url.origin === CHATGPT && chatgptPath) ||
			(url.origin === CLAUDE && CLAUDE_PATH.test(url.pathname)) ||
			(url.origin === SUPERHUMAN && (url.pathname === "/" || SUPERHUMAN_TASK.test(url.pathname)))) {
			return new URL(url.pathname, url.origin);
		}
	}
	throw new ChatCdpCommandError("invalid_target", "Expected a ChatGPT GPT, Claude new/chat, or Superhuman root/task target.");
}

export function parseChatCdpPort(value = process.env.CHAT_CDP_PORT ?? "9333"): number {
	if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65_535) {
		throw new ChatCdpCommandError("invalid_port", "Expected a loopback CDP port from 1 to 65535.");
	}
	return Number(value);
}

function providerOf(value: string): ChatCdpProvider | undefined {
	const url = URL.parse(value);
	if (url?.origin === CHATGPT) return "chatgpt";
	if (url?.origin === CLAUDE && CLAUDE_PATH.test(url.pathname)) return "claude";
	if (url?.origin === SUPERHUMAN && (url.pathname === "/" || SUPERHUMAN_TASK.test(url.pathname))) return "superhuman";
}

function pageExpression(provider: ChatCdpProvider, body: string, scanner = chatDom.toString()): string {
	const { origin, selectors } = CHAT_CDP_PROVIDERS[provider];
	return `(() => {
		if (location.origin !== ${JSON.stringify(origin)}) throw Error("Chat target changed");
		${provider === "superhuman" ? `if (location.pathname !== "/" && !${SUPERHUMAN_TASK}.test(location.pathname)) throw Error("Chat target changed");` : ""}
		const identity = String(performance.timeOrigin);
		const __name = (value) => value;
		const visible = (node) => {
			const rect = node.getBoundingClientRect();
			const style = getComputedStyle(node);
			return rect.width > 0 && rect.height > 0 && style.visibility === "visible" &&
				style.display !== "none" && !node.closest("[hidden], [inert], [aria-hidden=true]");
		};
		const dom = (${scanner})(document, visible, ${JSON.stringify(selectors)},
			${provider === "chatgpt"} && location.pathname.startsWith("/dots/"), (${findChatTurns.toString()}));
		${body}
	})()`;
}

/** Attach to a single existing page. Releasing the client only disconnects its socket. */
export async function withChatCdpPage<T>(
	options: { port: number; target: ChatTarget; tabId?: string; provider?: ChatCdpProvider },
	use: (page: ChatPage & { inspect(): Promise<ChatTurnStructure[]> }, tabId: string) => Promise<T>,
): Promise<T> {
	const target = typeof options.target === "string" ? options.target : parseChatTarget(options.target.href);
	const targetProvider = typeof target === "string" ? undefined : providerOf(target.href);
	if (options.provider && targetProvider && options.provider !== targetProvider) {
		throw new ChatCdpCommandError("invalid_target", "The URL does not match the selected provider.");
	}
	// An explicit tab can identify the provider for existing receipts. Keep bare
	// current and new on ChatGPT by default.
	const requestedProvider = options.provider ?? targetProvider ??
		(options.tabId && target === "current" ? undefined : "chatgpt");
	const endpoint = { host: HOST, port: parseChatCdpPort(String(options.port)) };
	const tabs = await CDP.List(endpoint).catch(() => {
		throw new ChatCdpCommandError("connection_failed", "Could not list loopback CDP targets.");
	});
	const targets = tabs.filter(
		(tab) => {
			const provider = providerOf(tab.url);
			return tab.type === "page" && provider !== undefined &&
				(!requestedProvider || provider === requestedProvider) &&
				(!options.tabId || tab.id === options.tabId);
		},
	);
	if (targets.length !== 1)
		throw new ChatCdpCommandError(
			targets.length ? "ambiguous_target" : "target_not_found",
			"Expected exactly one matching chat page. Choose its ID with --tab.",
		);
	const tab = targets[0];
	const provider = providerOf(tab.url)!;
	const { origin } = CHAT_CDP_PROVIDERS[provider];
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
	const command = <R>(effect: () => Promise<R>, abortSignal?: AbortSignal) =>
		withCdpCommandTimeout(
			client,
			{ timeoutMs: 10_000, timeoutMessage: "Chat page command timed out.", abortSignal },
			effect,
		);
	const evaluate = async <R>(body: string, scanner?: string, signal?: AbortSignal): Promise<R> => {
		const result = await command(() =>
			client.Runtime.evaluate({
				expression: pageExpression(provider, body, scanner),
				returnByValue: true,
				awaitPromise: false,
			}),
			signal,
		);
		if (result.exceptionDetails || result.result.value === undefined)
			throw new ChatCdpCommandError("target_unavailable", "Chat page evaluation failed.");
		return result.result.value as R;
	};
	const page: ChatPage & { inspect(): Promise<ChatTurnStructure[]> } = {
		inspect: () => evaluate("return dom;", inspectChatTurns.toString()),
		observe: (signal) => evaluate<ChatSnapshot>("return { ...dom.snapshot, document: identity };", undefined, signal),
		type: async (prompt, identity, onInsert) => {
			if (provider === "superhuman") {
				onInsert();
				await evaluate(`
					const editor = dom.composer;
					if (identity !== ${JSON.stringify(identity)} || editor?.tagName !== "TEXTAREA" ||
						dom.snapshot.composer !== "" || dom.snapshot.busy) throw Error("Composer changed");
					Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor, ${JSON.stringify(prompt)});
					editor.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText" }));
					return true;
				`);
				return;
			}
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
					dom.snapshot.dots !== ${baseline.dots} ||
					dom.snapshot.superhuman?.userCount !== ${JSON.stringify(baseline.superhuman?.userCount)} ||
					(${userChanged})) {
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
		forceFrame: async (signal) => {
			await command(() => client.Page.captureScreenshot({
				format: "png",
				fromSurface: true,
				clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 },
			}), signal);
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
		if (target !== "current") {
			const expected = target === "new"
				? new URL(provider === "claude" ? "/new" : "/", origin)
				: target as URL;
			const atExpectedPath = `location.pathname.replace(/\\/$/, "") === ${JSON.stringify(expected.pathname.replace(/\/$/, ""))}`;
			if (
				target !== "new" &&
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
					"The requested chat composer did not become available.",
				);
		}
		return await use(page, tab.id);
	} finally {
		await client.close().catch(() => undefined);
	}
}
