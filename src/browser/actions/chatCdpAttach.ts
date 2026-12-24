import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import CDP from "../cdp.js";
import { withCdpCommandTimeout } from "../../../packages/browser-service/src/guardedCdp.js";
import { reloadAndSettle } from "../../../packages/browser-service/src/service/ui.js";
import {
	CHAT_CDP_PROVIDERS,
	CLAUDE_MODELS,
	type ChatCdpProvider,
	matchesClaudeAttachment,
	verifyClaudePaste,
	type ClaudeAttachment,
	type ClaudePasteGuard,
	ClaudePasteGuardError,
	type EffortMode,
	type EffortProbe,
	type EffortResult,
	type EffortPredicate,
	type ModelStep,
	chatDom,
	chatReadiness,
	ChatCdpTargetChanged,
	ChatCdpInsertionTimeout,
	findChatTurns,
	inspectChatTurns,
	type ChatPage,
	type ChatPredicates,
	type ChatSnapshot,
	type ChatTurnStructure,
} from "./chatCdp.js";
import { dispatchComposerEnter } from "./domEvents.js";

const CHATGPT = CHAT_CDP_PROVIDERS.chatgpt.origin;
const CLAUDE = CHAT_CDP_PROVIDERS.claude.origin;
const CLAUDE_CONVERSATION = /^\/chat\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/?$/i;
const CLAUDE_PATH = new RegExp(`^/new/?$|${CLAUDE_CONVERSATION.source}`, "i");
const SUPERHUMAN = CHAT_CDP_PROVIDERS.superhuman.origin;
export const SUPERHUMAN_TASK = /^\/tasks\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/?$/i;
const CHATGPT_CONVERSATION = /^\/c\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/?$/i;
const INSERTION_TIMEOUT_MESSAGE = "Chat composer insertion timed out.";
const HOST = "127.0.0.1";
const CLAUDE_INSPECTION_INPUT = 'input[type="file"][data-testid="file-upload"]';

type ClaudeMenuItem = { role: "menuitem" | "menuitemradio"; text: string };
type EffortInspection = {
	nodes: { tag: string; role: string | null; attributes: Record<string, string>; text: string }[];
	slider: { min: number | null; max: number | null; now: number | null } | null;
	heading: string | null;
};
type AttachmentStructure = {
	nodes: { path: number[]; tag: string; role: string | null; attributes: Record<string, string>; text: string[] }[];
	buttons: { path: number[]; ariaLabel: string | null; testId: string | null; insideCard: boolean }[];
};
type AttachmentFileInput = {
	index: number; insideComposer: boolean; insideComposerForm: boolean; insideComposerRegion: boolean;
	accept: string | null; multiple: boolean; hidden: boolean; display: string;
	attributes: Record<string, string>; fileCount: number | null; eligible: boolean;
};
type AttachmentAlert = { role: string; textLength: number; text?: string };
type AttachmentCardText = { kind: "badge" | "file-name" | "aria-hidden"; text: string };
type AttachmentStateChange = { state: string; timestamp: string; tempFileExists: boolean | null };
type AttachmentSnapshot = AttachmentStructure & { fileInputs: AttachmentFileInput[] };
type AttachmentTrace = {
	selectedInput: number | null; selectionReason: string;
	setFileInputFiles: "not_attempted" | "error" | "ok";
	events: { input: number; change: number } | null;
	addedNodes: AttachmentStructure["nodes"]; alerts: AttachmentAlert[]; observationMs: number;
	cardText: AttachmentCardText[]; stateChanges: AttachmentStateChange[];
	tempFile: { pathPattern: string; sizeBytes: number; retainedWhilePending: boolean } | null;
};
type AttachmentInspection = AttachmentSnapshot & {
	before: AttachmentSnapshot | null; after: AttachmentSnapshot | null; trace: AttachmentTrace;
} & (
	{ state: "inspected"; cleared: true } |
	{ state: "failed"; reason: "attachment_unconfirmed" | "attachment_remove_unconfirmed"; cleared: false } |
	{ state: "failed"; reason: "attachment_failed"; cleared: boolean }
);
type PasteInspection = {
	paste_guard?: ClaudePasteGuard;
	card: (ClaudeAttachment & { nodes: { tag: string; role: string | null; attributes: Record<string, string>; text: string }[] }) | null;
	cleared: boolean;
} & ({ state: "inspected" } | { state: "failed"; reason: "attachment_unconfirmed" | "attachment_remove_unconfirmed" });
type ChatStateInspection = {
	provider: ChatCdpProvider;
	model_label: string | null;
	effort_label: null;
	composer_length: number | null;
};

type AttachedChatPage = ChatPage & {
	reload(): Promise<string>;
	inspect(): Promise<ChatTurnStructure[]>;
	inspectMenu(): Promise<ClaudeMenuItem[]>;
	inspectEffort(): Promise<EffortInspection>;
	inspectState(): Promise<ChatStateInspection>;
	inspectAttachment(mode: "paste" | "upload"): Promise<PasteInspection | AttachmentInspection>;
};

export type ChatTarget = "current" | "new" | URL;

type CommandFailure =
	| "invalid_target"
	| "invalid_port"
	| "chat_cdp_session_invalid"
	| "chat_cdp_inventory_unavailable"
	| "chat_cdp_session_absent"
	| "chat_cdp_session_ambiguous"
	| "chat_cdp_endpoint_invalid"
	| "chat_cdp_receipt_port_mismatch"
	| "invalid_prompt"
	| "attachment_unconfirmed"
	| "invalid_receipt"
	| "effort_unavailable"
	| "effort_unconfirmed"
	| "shared_chat_tab_invalid"
	| "shared_tab_owned_by_hub"
	| "target_not_found"
	| "ambiguous_target"
	| "target_not_ready"
	| "renderer_zero_viewport"
	| "recovery_unsafe"
	| "viewport_collapsed"
	| "target_unavailable"
	| "connection_failed";

type RendererViewport = { tabId: string; width: number; height: number };

export class ChatCdpCommandError extends Error {
	constructor(
		readonly reason: CommandFailure,
		message: string,
		readonly predicates?: ChatPredicates,
		readonly viewport?: RendererViewport,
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

export function parseChatCdpPort(value: string): number {
	if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65_535) {
		throw new ChatCdpCommandError("invalid_port", "Expected a loopback CDP port from 1 to 65535.");
	}
	return Number(value);
}

const inventorySchema = z.object({
	data: z.object({
		browsers: z.array(z.object({
			activeSessionIds: z.array(z.string()).default([]),
			cdpEndpoint: z.unknown(),
		})),
	}),
});

export async function resolveChatCdpEndpoint(options: { port?: string; session?: string } = {}) {
	const session = options.session ?? process.env.CHAT_CDP_SESSION ?? "chromiumq-2";
	if (!/^[A-Za-z0-9_.-]+$/.test(session)) {
		throw new ChatCdpCommandError("chat_cdp_session_invalid", "Expected a valid Agent Browser session name.");
	}
	const override = options.port ?? process.env.CHAT_CDP_PORT;
	if (override !== undefined) {
		const port = parseChatCdpPort(override);
		console.error(JSON.stringify({ state: "chat_cdp_port_override", source: options.port === undefined ? "CHAT_CDP_PORT" : "--port" }));
		return { session, port };
	}

	let inventory: z.infer<typeof inventorySchema>;
	try {
		const { stdout } = await promisify(execFile)("agent-browser", ["service", "browsers", "--json"], {
			timeout: 5_000,
		});
		inventory = inventorySchema.parse(JSON.parse(stdout));
	} catch {
		throw new ChatCdpCommandError("chat_cdp_inventory_unavailable", "Could not read Agent Browser inventory.");
	}
	const matches = inventory.data.browsers.filter(({ activeSessionIds }) =>
		activeSessionIds.some((id) => id.startsWith(`session:${session}:`)),
	);
	if (!matches.length) {
		throw new ChatCdpCommandError("chat_cdp_session_absent", "The Agent Browser session is absent.");
	}
	if (matches.length !== 1) {
		throw new ChatCdpCommandError("chat_cdp_session_ambiguous", "Multiple browsers match the Agent Browser session.");
	}
	const { cdpEndpoint } = matches[0];
	const match = typeof cdpEndpoint === "string"
		? /^ws:\/\/127\.0\.0\.1:([0-9]{1,5})\/devtools\/browser\/[A-Za-z0-9_-]+$/.exec(cdpEndpoint)
		: null;
	const port = Number(match?.[1]);
	if (!match || port < 1 || port > 65_535) {
		throw new ChatCdpCommandError("chat_cdp_endpoint_invalid", "The session has no valid loopback CDP endpoint.");
	}
	return { session, port };
}

function providerOf(value: string): ChatCdpProvider | undefined {
	const url = URL.parse(value);
	if (url?.origin === CHATGPT) return "chatgpt";
	if (url?.origin === CLAUDE && CLAUDE_PATH.test(url.pathname)) return "claude";
	if (url?.origin === SUPERHUMAN && (url.pathname === "/" || SUPERHUMAN_TASK.test(url.pathname))) return "superhuman";
}

function pageExpression(provider: ChatCdpProvider, body: string, scanner = chatDom.toString(), expectedPath?: string, guarded = false,
	confirmation?: { document: string; conversation: RegExp }): string {
	const { origin, selectors } = CHAT_CDP_PROVIDERS[provider];
	return `(() => {
		if (location.origin !== ${JSON.stringify(origin)}) ${guarded ? "return { chatCdpTargetChanged: true };" : 'throw Error("Chat target changed");'}
		${provider === "superhuman" ? `if (location.pathname !== "/" && !${SUPERHUMAN_TASK}.test(location.pathname)) throw Error("Chat target changed");` : ""}
		const identity = String(performance.timeOrigin);
		${confirmation ? `
			if (identity !== ${JSON.stringify(confirmation.document)} ||
				!${confirmation.conversation}.test(location.pathname))
				return { chatCdpTargetChanged: true };
		` : expectedPath ? `if (location.pathname !== ${JSON.stringify(expectedPath)}) ${guarded ? "return { chatCdpTargetChanged: true };" : 'throw Error("Chat path changed");'}` : ""}
		const __name = (value) => value;
		const layoutEligible = (node) => {
			const style = getComputedStyle(node);
			return style.visibility === "visible" && style.display !== "none" &&
				!node.closest("[hidden], [inert], [aria-hidden=true]");
		};
		const visible = (node) => {
			const rect = node.getBoundingClientRect();
			return rect.width > 0 && rect.height > 0 && layoutEligible(node);
		};
		const dom = (${scanner})(document, visible, ${JSON.stringify(selectors)},
			${provider === "chatgpt"} && location.pathname.startsWith("/dots/"), (${findChatTurns.toString()}), ${guarded},
			${provider === "chatgpt" ? "layoutEligible" : "undefined"});
		const viewportCollapsed = ${provider === "chatgpt"} &&
			(globalThis.innerWidth <= 1 || globalThis.innerHeight <= 1 || dom?.zeroEditorRect === true);
		${body}
	})()`;
}

/** Attach to a single existing page. Releasing the client only disconnects its socket. */
export async function withChatCdpPage<T>(
	options: { port: number; target: ChatTarget; tabId?: string; provider?: ChatCdpProvider; activateForMenus?: boolean; requireReady?: boolean; refuseTabId?: string; expectedPath?: string; guarded?: boolean; visibleDestination?: string; rendererViewport?: "check" | "recover"; inspectStateOnAttach?: true },
	use: (page: AttachedChatPage, tabId: string) => Promise<T>,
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
		throw options.guarded ? new ChatCdpTargetChanged() : new ChatCdpCommandError(
			targets.length ? "ambiguous_target" : "target_not_found",
			"Expected exactly one matching chat page. Supply the full CDP page ID with --tab.",
		);
	const tab = targets[0];
	if (tab.id === options.refuseTabId)
		throw new ChatCdpCommandError("shared_tab_owned_by_hub", "The communications hub owns the shared ChatGPT tab.");
	const provider = providerOf(tab.url)!;
	const requiresReady = options.requireReady && (provider !== "superhuman" || options.expectedPath !== undefined);
	if (requiresReady && provider === "superhuman" &&
		(target !== "current" || !options.tabId || !SUPERHUMAN_TASK.test(options.expectedPath ?? ""))) {
		throw new ChatCdpCommandError("invalid_target", "Go readiness requires an exact task path and tab ID.");
	}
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
	const command = <R>(effect: () => Promise<R>, abortSignal?: AbortSignal, insertion = false) =>
		withCdpCommandTimeout(
			client,
			{
				timeoutMs: insertion ? 60_000 : 10_000,
				timeoutMessage: insertion ? INSERTION_TIMEOUT_MESSAGE : "Chat page command timed out.",
				abortSignal,
			},
			effect,
		).catch((error: unknown) => {
			if (insertion && error instanceof Error && error.message === INSERTION_TIMEOUT_MESSAGE)
				throw new ChatCdpInsertionTimeout();
			throw error;
		});
	let reloadPath: string | undefined;
	const evaluate = async <R>(
		body: string, scanner?: string, signal?: AbortSignal,
		effect?: "insertion" | { document: string; conversation: RegExp },
	): Promise<R> => {
		const result = await command(() =>
			client.Runtime.evaluate({
				expression: pageExpression(provider, body, scanner, options.expectedPath ?? reloadPath, options.guarded,
					typeof effect === "object" ? effect : undefined),
				returnByValue: true,
				awaitPromise: false,
			}),
			signal, effect === "insertion",
		);
		if (result.exceptionDetails || result.result.value === undefined)
			throw new ChatCdpCommandError("target_unavailable", "Chat page evaluation failed.");
		if (options.guarded && result.result.value?.chatCdpTargetChanged === true) throw new ChatCdpTargetChanged();
		return result.result.value as R;
	};
	const measureRendererViewport = async (): Promise<RendererViewport> => {
		const metrics = await command(() => client.Page.getLayoutMetrics()).catch(() => undefined);
		const width = metrics?.cssLayoutViewport?.clientWidth;
		const height = metrics?.cssLayoutViewport?.clientHeight;
		if (typeof width !== "number" || !Number.isFinite(width) ||
			typeof height !== "number" || !Number.isFinite(height)) {
			throw new ChatCdpCommandError("target_unavailable", "Could not measure the CSS layout viewport.");
		}
		return { tabId: tab.id, width, height };
	};
	const zeroRendererViewport = (viewport: RendererViewport) => new ChatCdpCommandError(
		"renderer_zero_viewport", "The chat tab has a zero renderer viewport.", undefined, viewport,
	);

	const recoverRendererViewport = async (viewport: RendererViewport) => {
		const unsafe = () => new ChatCdpCommandError(
			"recovery_unsafe", "Could not prove that this chat tab was safe to reload.", undefined, viewport,
		);
		if (provider !== "chatgpt") throw unsafe();

		try {
			await command(() => client.Page.enable());
			const readFrame = async () => (await command(() => client.Page.getFrameTree())).frameTree.frame;
			const before = await readFrame();
			if (!before.loaderId || before.url !== tab.url) throw unsafe();

			// Use the canonical editor and explicit idle Send control. Geometry is
			// unusable here, so hidden drafts and busy markers also block recovery.
			const safe = await evaluate<boolean>(`
				if (location.href !== ${JSON.stringify(tab.url)}) return false;
				const candidates = document.querySelectorAll(${JSON.stringify(CHAT_CDP_PROVIDERS.chatgpt.selectors.composer.join(", "))});
				if (candidates.length !== 1) return false;
				const editor = candidates[0];
				if (!editor.matches("#prompt-textarea") || !layoutEligible(editor) ||
					editor.closest('dialog, [role="dialog"]') || editor.matches('[disabled], [aria-disabled="true"], [readonly]')) return false;
				const form = editor.closest("form");
				if (!form) return false;
				const send = form.querySelectorAll(${JSON.stringify(CHAT_CDP_PROVIDERS.chatgpt.selectors.send.join(", "))});
				if (send.length !== 1 || !layoutEligible(send[0]) ||
					!send[0].matches('[disabled], [aria-disabled="true"]')) return false;
				if (document.querySelector(${JSON.stringify(CHAT_CDP_PROVIDERS.chatgpt.selectors.stop +
					', [aria-busy="true"], [data-talvt-turn-state="in_progress"], [data-is-streaming="true"]')})) return false;
				if (form.querySelector('[data-testid*="attachment"], [data-testid*="chip"], [data-testid="file-thumbnail"], ' +
					'[data-testid="file-card"], [data-inline-selection-pill], [role="progressbar"], button[aria-label^="Remove" i]') ||
					Array.from(form.querySelectorAll('input[type="file"]')).some(input => input.files?.length)) return false;
				if (editor.tagName === "TEXTAREA") return editor.value === "";
				if (!editor.matches('[contenteditable="true"]') || editor.textContent !== "") return false;
				return editor.childNodes.length === 0 ||
					(editor.childNodes.length === 1 && editor.firstElementChild?.matches("p") &&
						(editor.firstElementChild.childNodes.length === 0 ||
							(editor.firstElementChild.childNodes.length === 1 && editor.firstElementChild.firstElementChild?.matches("br"))));
			`, "() => null");
			if (safe !== true) throw unsafe();

			// The loader ID makes Chromium reject a racing cross-document navigation.
			// Register before issuing reload, then wait for the same tab to load once.
			let unsubscribe!: () => void;
			const loaded = new Promise<void>(resolve => {
				unsubscribe = client["Page.loadEventFired"](() => resolve());
			});
			try {
				const reload = await command(() => reloadAndSettle(client, {
					expectedLoaderId: before.loaderId,
					waitForDocumentReady: false,
					mutationSource: "chat-cdp:zero-renderer-viewport",
				}));
				if (!reload.ok) throw unsafe();
				const deadline = AbortSignal.timeout(10_000);
				await Promise.race([
					loaded,
					new Promise<never>((_, reject) => {
						deadline.addEventListener("abort", () => reject(deadline.reason), { once: true });
					}),
				]);
			} finally {
				unsubscribe();
			}
			const after = await readFrame();
			if (!after.loaderId || after.loaderId === before.loaderId || after.url !== tab.url) throw unsafe();
			reloadPath = new URL(tab.url).pathname;
		} catch {
			throw unsafe();
		}
	};
	const preflightRendererViewport = async () => {
		const viewport = await measureRendererViewport();
		if (viewport.width > 1 && viewport.height > 1) return;
		if (options.rendererViewport !== "recover") throw zeroRendererViewport(viewport);
		await recoverRendererViewport(viewport);
		const after = await measureRendererViewport();
		if (after.width <= 1 || after.height <= 1) throw zeroRendererViewport(after);
	};

	type Point = { x: number; y: number };
	const mouseMove = (point: Point) => command(() => client.Input.dispatchMouseEvent({ type: "mouseMoved", ...point }));
	const mouseGesture = async (start: Point, end?: Point, hoverMs = 0, intermediate = true) => {
		await mouseMove(start);
		if (hoverMs) await delay(hoverMs);
		await command(() => client.Input.dispatchMouseEvent({
			type: "mousePressed", ...start, button: "left", buttons: 1, clickCount: 1,
		}));
		try {
			if (end) {
				for (const fraction of intermediate ? [0.5, 1] : [1]) {
					await command(() => client.Input.dispatchMouseEvent({
						type: "mouseMoved", x: start.x + (end.x - start.x) * fraction,
						y: start.y + (end.y - start.y) * fraction, button: "left", buttons: 1,
					}));
				}
			}
		} finally {
			await command(() => client.Input.dispatchMouseEvent({
				type: "mouseReleased", ...(end ?? start), button: "left", buttons: 0, clickCount: 1,
			}));
		}
	};
	const pointHelper = `
		const center = node => {
			const rect = node?.getBoundingClientRect();
			return rect && rect.width > 0 && rect.height > 0
				? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
				: null;
		};
	`;
	const popups = `
		const popupSelector = '[data-radix-popper-content-wrapper], [role="menu"]';
		const controlledId = button?.getAttribute("aria-controls");
		const popovers = controlledId ? [document.getElementById(controlledId)].filter(Boolean) :
			[...document.querySelectorAll(popupSelector)].filter(node => !node.parentElement?.closest(popupSelector));
	`;
	const selectedLevel = `
		const levelNodes = owner?.querySelectorAll('[data-effort-header="true"] span[data-effort-only]');
		const levelNode = levelNodes?.length === 1 && visible(levelNodes[0]) ? levelNodes[0] : null;
		const level = (levelNode?.innerText ?? levelNode?.textContent ?? "").trim();
	`;
	let effortUrl: string | undefined;
	const evaluateEffort = async <R>(body: string, scanner?: string): Promise<R> => {
		const result = await evaluate<R | "route_changed">(body, scanner);
		if (result === "route_changed") throw new ChatCdpTargetChanged();
		return result;
	};
	// Bind effort proof to the URL as well as the document. ChatGPT changes
	// conversation routes without replacing the document.
	let effortSelection: { range: number; index: number; priorLabel: string; powerSlider: boolean } | undefined;
	let closedEffortIndex: number | undefined;
	const effort = async (target: number, originalDocument: string, mode: "inspect" | EffortMode,
		probe?: (detail: EffortProbe) => void, inspected?: (result: EffortInspection) => void): Promise<EffortResult> => {
		if (mode === "set") {
			effortSelection = undefined;
			closedEffortIndex = undefined;
		}
		const astraLabels = target === 3 ? ["extra high", "heavy"] : target === 4 ? ["max"] : [];
		const canProveClosed = mode === "set" || (mode === "verify" && closedEffortIndex === target);
		const expectedUrl = mode === "verify" || mode === "rollback" ? effortUrl : undefined;
		const guard = `
			if (identity !== ${JSON.stringify(originalDocument)} ||
				(${JSON.stringify(expectedUrl)} !== undefined && location.href !== ${JSON.stringify(expectedUrl)}))
				return "route_changed";
		`;
		const controls = `
			const buttons = [...document.querySelectorAll('button[aria-label="Select ChatGPT model"][aria-haspopup="menu"]')].filter(visible);
			const button = buttons.length === 1 ? buttons[0] : null;
		`;
		let previous: number | undefined;
		let session: { url: string; composerFocused: boolean } | null = null;
		let result: EffortResult;
		let branch = "evaluation_failed";
		let sessionFound = false;
		let buttonVisible = false;
		let buttonEnabled = false;
		let snapshot = {
			expanded: false, sliderFound: false, value: null as number | null,
			range: null as number | null, selectedLabel: "", powerSlider: false,
			predicate: null as EffortPredicate | null, proven: false, locked: false, limited: false, start: null as Point | null, end: null as Point | null,
		};
		const report = () => mode !== "inspect" && probe?.({
			mode, sessionFound, buttonVisible, buttonEnabled,
			expanded: snapshot.expanded, sliderFound: snapshot.sliderFound, value: snapshot.value,
			positionMatched: snapshot.proven, locked: snapshot.locked, branch,
		});
		const fail = (predicate: EffortPredicate, reason: NonNullable<EffortResult["reason"]> = "effort_unconfirmed",
			path: string = predicate): EffortResult => {
			branch = path;
			return { reason, predicate };
		};
		try {
			const opening = await evaluateEffort<{
				url: string; composerFocused: boolean; buttonVisible: boolean; buttonEnabled: boolean;
				openAt: Point | null; alreadySet: boolean;
			}>(`
				${guard}
				${controls}
				const buttonEnabled = Boolean(button && !button.matches('[disabled], [aria-disabled="true"], [data-disabled]'));
				if (!buttonEnabled) return { url: location.href, composerFocused: false, buttonVisible: buttons.length > 0, buttonEnabled };
				const composerFocused = Boolean(dom.composer && document.activeElement === dom.composer);
				${pointHelper}
				const expanded = button.getAttribute("aria-expanded");
				let alreadySet = false;
				if (${canProveClosed && astraLabels.length > 0} && expanded === "false") {
					const composerRoot = dom.composer?.closest("form, [data-chatgpt-composer], [data-testid*='composer']");
					const label = (button.innerText ?? button.textContent ?? "").replace(/\\s+/g, " ").trim().toLowerCase();
					alreadySet = Boolean(composerRoot?.contains(button)) &&
						${JSON.stringify(astraLabels)}.some(effort => label === "6.3 astra " + effort);
				}
				return { url: location.href, composerFocused, buttonVisible: true, buttonEnabled, alreadySet,
					openAt: expanded !== "true" ? center(button) : null };
			`);
			sessionFound = true;
			buttonVisible = opening.buttonVisible;
			buttonEnabled = opening.buttonEnabled;
			if (!buttonEnabled) {
				const unavailable = fail(buttonVisible ? "button_disabled_or_ambiguous" : "button_missing", "effort_unavailable");
				report();
				return unavailable;
			}
			session = opening;
			if (mode === "set") effortUrl = session.url;
			if (!opening.alreadySet && opening.openAt) await mouseGesture(opening.openAt);
			const scan = async () => {
				snapshot = await evaluateEffort<typeof snapshot>(`
				${guard}
				if (location.href !== ${JSON.stringify(session?.url)}) return "route_changed";
				${controls}
				${popups}
				const expanded = button?.getAttribute("aria-expanded") === "true";
				// The owned Radix thumb can have no layout box and can be
				// excluded from the accessibility tree while still accepting focus.
				const sliders = expanded
					? popovers.flatMap(popup => [...popup.querySelectorAll('[role="slider"]')].filter(node =>
						!node.closest("[hidden], [inert]") &&
						(controlledId || !node.closest("[aria-hidden=true]") ||
							node.closest('[data-merged-picker="true"] [data-reasoning-slider="true"]')) &&
						getComputedStyle(node).visibility === "visible" && getComputedStyle(node).display !== "none"))
					: [];
				const slider = sliders.length === 1 ? sliders[0] : null;
				const owner = popovers.find(node => slider && node.contains(slider));
				const popup = slider?.closest("[data-radix-popper-content-wrapper]") ?? owner;
				const disabled = node => node.matches('[disabled], [aria-disabled="true"], [data-disabled]');
				const max = slider?.getAttribute("aria-valuemax");
				const range = slider?.getAttribute("aria-valuemin") === "0" && (max === "4" || max === "5") ? Number(max) : null;
				const raw = slider?.getAttribute("aria-valuenow") ?? "";
				const value = range !== null && /^[0-5]$/.test(raw) && Number(raw) <= range ? Number(raw) : null;
				const labels = [...(range === 5 ? owner : popup)?.querySelectorAll("*") ?? []].filter(node =>
					visible(node) && (node.getAttribute("role") === "status" || !node.children.length));
				const text = node => (node.textContent ?? "").trim();
				const rows = labels.flatMap(node => {
					const label = text(node);
					const match = label.match(/(?:^|[,\\s])([0-9])\\s+of\\s+([0-9])(?:$|[.!?](?:\\s|$))/i);
					return match ? [{ ordinal: Number(match[1]), count: Number(match[2]) }] : [];
				});
				const positions = new Set(rows.map(row => row.ordinal));
				const requested = ${target};
				const powerSlider = range === 4 && slider.closest("[data-model-picker-power-slider]");
				${selectedLevel}
				const selectedLabel = level.toLowerCase();
				const restoring = ${mode === "rollback" || mode === "restore"};
				const expectedLabels = restoring ? [${JSON.stringify(effortSelection?.priorLabel ?? "")}] :
					${JSON.stringify(astraLabels)};
				let predicate = null;
				if (range === null) predicate = "slider_range";
				else if (value === null) predicate = "slider_value";
				else if (range === 5) {
					if (!selectedLabel || requested === 5 || (value === requested && expectedLabels.length &&
						!expectedLabels.includes(selectedLabel))) predicate = "label_mismatch";
					else if (owner.querySelectorAll('span[data-selected="true"]').length !== value + 1)
						predicate = "ordinal_mismatch";
				} else if (positions.size === 0 && !powerSlider) predicate = "ordinal_missing";
				else if (positions.size > 0 && (positions.size !== 1 || !positions.has(value + 1) ||
					rows.some(row => row.count !== range + 1))) predicate = "ordinal_mismatch";
				else if (powerSlider && value === range && requested === range) {
					const maximumLabels = [...popup.querySelectorAll('span[data-maximum="true"]')].filter(visible);
					const ticks = [...powerSlider.querySelectorAll('span[data-selected]')].filter(visible);
					if (selectedLabel !== "pro" || maximumLabels.length !== 1 || maximumLabels[0] !== levelNode)
						predicate = "label_mismatch";
					else if (ticks.length !== range + 1 ||
						ticks.filter(tick => tick.getAttribute("data-selected") === "true").length !== value + 1)
						predicate = "ordinal_mismatch";
				}
				const locked = Boolean(slider && (disabled(slider) ||
					[...popup.querySelectorAll('[data-value="' + requested + '"]')].some(node => visible(node) && disabled(node))));
				const limited = requested === 4 && labels.some(node => /^Usage limit reached\\b/i.test(text(node)));
				${pointHelper}
				const thumb = slider?.getBoundingClientRect();
				const track = slider?.parentElement?.closest('[data-orientation="horizontal"]');
				const rail = track?.getBoundingClientRect();
				let start = null, end = null;
				if (value !== null && rail?.width > (thumb?.width ?? 0) && rail.height > 0) {
					const y = rail.top + rail.height / 2;
					const xAt = index => rail.left + Math.max(0.5, Math.min(rail.width - 0.5,
						rail.width * (getComputedStyle(track).direction === "rtl" ? range - index : index) / range));
					start = center(slider) ?? { x: xAt(value), y };
					end = { x: xAt(requested), y };
				}
				return { expanded, sliderFound: Boolean(slider), value, range, selectedLabel, powerSlider: Boolean(powerSlider),
					predicate, proven: predicate === null, locked, limited, start, end };
			`, "() => null");
				return snapshot;
			};
			const sample = async (expected?: number) => {
				let current = await scan();
				for (let tries = 0; tries < 5 && (!current.proven || (expected !== undefined && current.value !== expected)); tries++) {
					await delay(50);
					current = await scan();
				}
				return current;
			};
			const apply = async (): Promise<EffortResult> => {
				if (opening.alreadySet) {
					if (mode === "set") closedEffortIndex = target;
					snapshot.value = target;
					snapshot.proven = true;
					branch = "effort_already_set";
					return {};
				}
				if (mode === "inspect") {
					const read = () => evaluateEffort<EffortInspection | null>(`
						${guard}
						${controls}
						${popups}
						if (location.href !== ${JSON.stringify(session?.url)}) return "route_changed";
						const candidates = popovers.filter(node =>
							visible(node) && (controlledId || node.querySelector('[role="slider"]')));
						const owner = candidates.length === 1 ? candidates[0] : null;
						if (button?.getAttribute("aria-expanded") !== "true" || !owner ||
							owner.matches("main, form, article, [contenteditable]") ||
							owner.querySelector("form, article, [contenteditable], textarea, [data-message-author-role]")) return null;
						const redactText = raw => {
							const value = raw.trim().replace(/\\s+/g, " ");
							if (!value) return "";
							return /^(?:(?:low|light|standard|extended|high|extra high|heavy|max|pro)(?:, [0-9] of [0-9])?|[0-9]+(?:\\.[0-9]+)? (?:Astra|Pro|Thinking|Instant)(?: [›>])?|Usage limit reached|Use Left and Right arrow keys to adjust power)$/i.test(value)
								? value.slice(0, 24) : "[redacted]";
						};
						const attributeValue = value => /^(?:-?[0-9]{1,3}|true|false|menu|horizontal|vertical|open|closed|checked|unchecked|on|off|selected|active|inactive|)$/i.test(value)
							? value : redactText(value);
						const nodes = [owner, ...owner.querySelectorAll("*")].map(node => ({
							tag: node.tagName.toLowerCase(),
							role: node.hasAttribute("role")
								? (/^(?:button|dialog|group|heading|menu|menuitem|menuitemradio|menuitemcheckbox|none|presentation|separator|slider|status|switch|tooltip)$/.test(node.getAttribute("role"))
									? node.getAttribute("role") : "[redacted]")
								: null,
							attributes: Object.fromEntries([...node.attributes]
								.filter(({ name }) => /^(?:aria|data)-/.test(name))
								.map(({ name, value }) => [name, attributeValue(value)])),
							text: visible(node) ? redactText(node.innerText ?? node.textContent ?? "") : "",
						}));
						const sliders = [...owner.querySelectorAll('[role="slider"]')].filter(node => !node.closest("[hidden], [inert]"));
						const number = (node, name) => {
							const value = node.getAttribute("aria-value" + name);
							return value !== null && /^-?[0-9]{1,3}$/.test(value) ? Number(value) : null;
						};
						const slider = sliders.length === 1 ? sliders[0] : null;
						${selectedLevel}
						return {
							nodes,
							slider: slider && { min: number(slider, "min"), max: number(slider, "max"), now: number(slider, "now") },
							heading: level ? redactText(level) : null,
						};
					`, "() => null");
					let inspection = await read();
					for (let tries = 0; !inspection && tries < 5; tries++) {
						await delay(50);
						inspection = await read();
					}
					if (!inspection) return fail("menu_not_expanded", "effort_unavailable");
					inspected?.(inspection);
					return {};
				}
				const provenIndex = effortSelection?.index ?? closedEffortIndex;
				const current = await sample(mode === "verify" ? provenIndex : undefined);
				if (!current.sliderFound) return fail(current.expanded ? "slider_missing" : "menu_not_expanded",
					mode === "set" ? "effort_unavailable" : "effort_unconfirmed");
				if (current.predicate) return fail(current.predicate);
				const { range } = current;
				if (range === null || current.value === null) return fail("slider_value");
				if (effortSelection && mode !== "set" &&
					(range !== effortSelection.range || current.powerSlider !== effortSelection.powerSlider)) return fail("slider_range");
				if (mode === "verify" && target !== provenIndex)
					return fail("label_mismatch");
				if (mode === "verify" && current.value !== target) return fail("selection_changed");
				if (range === 5 && current.locked)
					return current.limited ? fail("usage_limited", "effort_limited") : fail("locked", "effort_unavailable");
				let confirmed = current;
				if (current.value !== target) {
					if (!current.start || !current.end) return fail("slider_geometry_unconfirmed");
					if (mode === "set") {
						previous = current.value;
						effortSelection = { range, index: target, priorLabel: current.selectedLabel, powerSlider: current.powerSlider };
					}
					// Avoid a midway pointer sample on a different six-stop detent.
					await mouseGesture(current.start, current.end, 0, range === 4);
					confirmed = await sample(target);
					if (confirmed.locked && (range === 5 || confirmed.value === current.value)) {
						return confirmed.limited ? fail("usage_limited", "effort_limited", "usage_limit") :
							fail("locked", "effort_unavailable", "target_locked");
					}
					if (!confirmed.sliderFound) return fail("slider_missing");
					if (confirmed.predicate) return fail(confirmed.predicate);
					if (confirmed.range !== range || confirmed.powerSlider !== current.powerSlider) return fail("slider_range");
					if (confirmed.value !== target) return fail("selection_changed", "effort_unconfirmed", "drag_unconfirmed");
				}
				if (confirmed.limited && (mode === "set" || mode === "verify")) return fail("usage_limited", "effort_limited", "usage_limit");
				if (mode === "set") effortSelection = { range, index: target, priorLabel: current.selectedLabel, powerSlider: current.powerSlider };
				branch = "confirmed";
				return {};
			};
			result = await apply();
		} catch (error) {
			result = fail(error instanceof ChatCdpTargetChanged ? "route_changed" : "evaluation_failed");
		}
		if (session) {
			try {
				const closeAt = await evaluateEffort<Point | null>(`
					${guard}
					${controls}
					if (location.href !== ${JSON.stringify(session.url)}) return "route_changed";
					if (!button) throw Error("Effort menu missing");
					${pointHelper}
					return button.getAttribute("aria-expanded") === "true" ? center(button) : null;
				`, "() => null");
				if (closeAt) await mouseGesture(closeAt);
				const readClosed = () => evaluateEffort<boolean | "label_mismatch">(`
					${guard}
					${controls}
					if (location.href !== ${JSON.stringify(session.url)}) return "route_changed";
					if (!button || button.getAttribute("aria-expanded") === "true") return false;
					${mode === "inspect" ? `${popups}
						if (popovers.some(visible)) return false;
					` : ""}
					if (${session.composerFocused}) dom.composer?.focus();
					if (${!result.reason && snapshot.powerSlider && target === 4 && (mode === "set" || mode === "verify")}) {
						const label = (button.innerText ?? button.textContent ?? "").trim();
						if (!/\\spro$/i.test(label)) return "label_mismatch";
					}
					return true;
				`);
				let closed = await readClosed();
				for (let tries = 0; mode === "inspect" && !closed && tries < 5; tries++) {
					await delay(50);
					closed = await readClosed();
				}
				if (closed === "label_mismatch") result = fail(closed);
				else if (!closed) throw Error("Effort menu remains open");
			} catch (error) {
				if (mode === "inspect" || !result.reason)
					result = fail(error instanceof ChatCdpTargetChanged ? "route_changed" : "menu_close_unconfirmed");
			}
		}
		report();
		return { ...result, previous };
	};
	const claudeControls = `
		const only = nodes => nodes.length === 1 ? nodes[0] : null;
		const eligible = node => visible(node) && !node.matches('[disabled], [aria-disabled="true"], [data-disabled]');
		const button = only([...document.querySelectorAll('button[aria-label^="Model: "]')].filter(eligible));
		const rawText = node => node.innerText ?? node.textContent ?? "";
		const normalize = value => value.replace(/[\\uE000-\\uF8FF\\u200B-\\u200D\\uFEFF]/g, "").replace(/\\s+/g, " ").trim();
		const text = node => normalize(rawText(node));
		const modelName = node => normalize(rawText(node).trimStart().split(/\\r?\\n/, 1)[0]);
		const label = button?.getAttribute("aria-label").slice("Model: ".length);
		const suffix = label?.match(/(?:\\s*[·|]\\s*|\\s+)(Extra|Low|Medium|High|Max)$/);
		const effortLabel = suffix?.[1] ?? "";
		const current = suffix ? label.slice(0, suffix.index).trim() : label;
	`;
	const scanClaudeMenu = (name?: string, originalDocument?: string, expectedUrl?: string) => evaluate<{ url: string; document: string; current: string | null; button: Point | null;
			menuOpen: boolean; menuCount: number; item: Point | null; more: Point | null; checked: boolean; items: ClaudeMenuItem[] }>(`
			if ((${JSON.stringify(originalDocument)} !== undefined && identity !== ${JSON.stringify(originalDocument)}) ||
				(${JSON.stringify(expectedUrl)} !== undefined && location.href !== ${JSON.stringify(expectedUrl)}))
				throw Error("Model target changed");
			${pointHelper}
			${claudeControls}
			const menus = [...document.querySelectorAll('[role="menu"]')].filter(visible);
			const entries = [...document.querySelectorAll('[role="menu"] :is([role="menuitem"], [role="menuitemradio"])')].filter(visible);
			const item = only(entries.filter(node => node.getAttribute("role") === "menuitemradio")
				.filter(node => eligible(node) && modelName(node) === ${JSON.stringify(name)}));
			const more = only([...document.querySelectorAll('[role="menu"] [role="menuitem"]')]
				.filter(node => eligible(node) && text(node) === "More models"));
			return { url: location.href, document: identity, current: current ?? null, button: center(button),
				menuOpen: menus.length > 0, menuCount: menus.length, item: center(item), more: center(more),
				checked: item?.getAttribute("aria-checked") === "true",
				items: ${name === undefined} ? entries.map(node => ({ role: node.hasAttribute("role")
								? (/^(?:button|dialog|group|heading|menu|menuitem|menuitemradio|menuitemcheckbox|none|presentation|separator|slider|status|switch|tooltip)$/.test(node.getAttribute("role"))
									? node.getAttribute("role") : "[redacted]")
								: null, text: text(node) })) : [] };
		`, "() => null");
	type ClaudeMenu = Awaited<ReturnType<typeof scanClaudeMenu>>;
	const waitForClaudeMenu = async (
		scan: () => Promise<ClaudeMenu>, url: string, predicate: (state: ClaudeMenu) => boolean,
	) => {
		const deadline = performance.now() + 3_000;
		for (;;) {
			const state = await scan();
			if (state.url !== url) throw Error("Model menu moved");
			if (predicate(state)) return state;
			const remaining = deadline - performance.now();
			if (remaining <= 0) return;
			await delay(Math.min(100, remaining));
		}
	};
	const moreModelsOpened = (state: ClaudeMenu, top: ClaudeMenu) =>
		state.menuCount > top.menuCount || (state.menuOpen && !state.more);
	const inspectClaudeMenu = async (): Promise<ClaudeMenuItem[]> => {
		const unavailable = () => new ChatCdpCommandError("target_unavailable", "Claude model menu unavailable.");
		if (provider !== "claude") throw unavailable();
		const first = await scanClaudeMenu();
		if (!first.button || first.menuOpen) throw unavailable();
		const scan = () => scanClaudeMenu(undefined, first.document, first.url);
		const waitFor = (predicate: (state: ClaudeMenu) => boolean) =>
			waitForClaudeMenu(scan, first.url, predicate);
		await mouseGesture(first.button);
		try {
			const top = await waitFor(state => state.menuOpen && state.items.length > 0);
			if (!top) throw unavailable();
			if (!top.more) return top.items;
			await mouseGesture(top.more, undefined, 100);
			const extraItems = (state: ClaudeMenu) =>
				state.items.filter(item => !top.items.some(entry => entry.role === item.role && entry.text === item.text));
			const opened = await waitFor(state => moreModelsOpened(state, top) && extraItems(state).length > 0);
			if (!opened) throw unavailable();
			return [...top.items, ...extraItems(opened)];
		} finally {
			const state = await scan();
			if (state.menuOpen) {
				if (!state.button) throw unavailable();
				await mouseGesture(state.button);
				if (!(await waitFor(current => !current.menuOpen))) throw unavailable();
			}
		}
	};
	let modelUrl: string | undefined;
	const claudeModel: NonNullable<ChatPage["model"]> = async (target, originalDocument, mode) => {
		const name = Object.hasOwn(CLAUDE_MODELS, target)
			? CLAUDE_MODELS[target as keyof typeof CLAUDE_MODELS] : target;
		const expectedUrl = mode === "verify" || mode === "rollback" ? modelUrl : undefined;
		let previous: string | undefined;
		try {
			const first = await scanClaudeMenu(name, originalDocument, expectedUrl);
			if (mode === "set") modelUrl = first.url;
			if (first.button && first.current === name && !first.menuOpen) return {};
			const scan = () => scanClaudeMenu(name, originalDocument, first.url);
			const waitFor = (predicate: (state: ClaudeMenu) => boolean) =>
				waitForClaudeMenu(scan, first.url, predicate);
			try {
				if (!first.button) return { reason: "model_unavailable", step: "button" };
				if (mode === "verify") return { reason: "model_unconfirmed" };
				if (!first.menuOpen) await mouseGesture(first.button);
				const opened = await waitFor(state => state.menuOpen);
				if (!opened) return { reason: "model_unavailable", step: "menu_open" };
				const top = opened.item || opened.more ? opened :
					await waitFor(state => Boolean(state.item || state.more));
				let item = top?.item;
				if (!item) {
					if (!top?.more) return { reason: "model_unavailable", step: "more" };
					await mouseGesture(top.more, undefined, 100);
					const submenu = await waitFor(state => Boolean(state.item) || moreModelsOpened(state, top));
					if (!submenu) return { reason: "model_unavailable", step: "more" };
					item = submenu.item ?? (await waitFor(state => Boolean(state.item)))?.item;
					if (!item) return { reason: "model_unavailable", step: "item" };
				}
				if (mode === "set" && first.current && first.current !== name) previous = first.current;
				await mouseGesture(item, undefined, 100);
				const closed = await waitFor(state => state.current === name && !state.menuOpen);
				if (!closed?.button) return { previous, reason: "model_unconfirmed" };
				await mouseGesture(closed.button);
				const proof = await waitFor(state => state.menuCount === 1 && state.checked && state.current === name);
				return proof ? { previous } : { previous, reason: "model_unconfirmed" };
			} finally {
				const state = await scan();
				if (state.menuOpen) {
					if (!state.button) throw Error("Claude model button unavailable during close");
					await mouseGesture(state.button);
					if (!(await waitFor(current => !current.menuOpen))) throw Error("Claude model menu remains open");
				}
			}
		} catch {
			return { previous, reason: "model_unconfirmed" };
		}
	};
	// Keep the same effort index contract as chat-cdp. Claude's Extra is
	// observable for restoration, while Max is never selected here.
	const claudeLevels = ["Extra", "Low", "Medium", "High", "Max"] as const;
	const claudeEffort: NonNullable<ChatPage["effort"]> = async (target, originalDocument, mode) => {
		const targetLabel = claudeLevels[target];
		if (!targetLabel || targetLabel === "Max") return { reason: "effort_unavailable", predicate: "unsupported_level" };
		const expectedUrl = mode === "verify" || mode === "rollback" ? effortUrl : mode === "set" ? modelUrl : undefined;
		const scan = () => evaluateEffort<{ url: string; value: number; button: Point | null;
			submenu: Point | null; option: Point | null }>(`
			if (identity !== ${JSON.stringify(originalDocument)} ||
				(${JSON.stringify(expectedUrl)} !== undefined && location.href !== ${JSON.stringify(expectedUrl)}))
				return "route_changed";
			${pointHelper}
			${claudeControls}
			const value = ${JSON.stringify(claudeLevels)}.indexOf(effortLabel);
			const submenu = only([...document.querySelectorAll('[role="menu"] [role="menuitem"]')].filter(node =>
				eligible(node) && /^Effort(?:[\\s/|]|$)/.test(text(node))));
			const option = only([...document.querySelectorAll('[role="menu"] [role="menuitemradio"]')].filter(node =>
				eligible(node) && (text(node) === ${JSON.stringify(targetLabel)} ||
					text(node) === ${JSON.stringify(targetLabel + " Recommended")})));
			return { url: location.href, value, button: center(button), submenu: center(submenu), option: center(option) };
		`, "() => null");
		const ready = async (predicate: (state: Awaited<ReturnType<typeof scan>>) => boolean, url: string) => {
			for (let attempt = 0; attempt <= 5; attempt++) {
				const state = await scan();
				if (state.url !== url) throw new ChatCdpTargetChanged();
				if (predicate(state)) return state;
				if (attempt < 5) await delay(50);
			}
		};
		let previous: number | undefined;
		try {
			const state = await scan();
			const { url, value, button } = state;
			if (!button || value < 0) return {
				reason: mode === "set" ? "effort_unavailable" : "effort_unconfirmed",
				predicate: button ? "label_mismatch" : "button_missing",
			};
			if (mode === "verify") return value === target ? {} : { reason: "effort_unconfirmed", predicate: "selection_changed" };
			if (mode === "set") effortUrl = url;
			if (value === target) return {};
			if (!state.submenu && !state.option) await mouseGesture(button);
			const menu = await ready(current => Boolean(current.submenu || current.option), url);
			if (!menu) return { reason: "effort_unavailable", predicate: "menu_not_expanded" };
			if (!menu.option && menu.submenu) {
				await mouseMove(menu.submenu);
			}
			const options = await ready(current => Boolean(current.option), url);
			if (!options?.option) return { reason: "effort_unavailable", predicate: "label_mismatch" };
			if (mode === "set") previous = value;
			await mouseGesture(options.option);
			return await ready(current => current.value === target && !current.submenu && !current.option, url)
				? { previous } : { previous, reason: "effort_unconfirmed", predicate: "selection_changed" };
		} catch (error) {
			return {
				previous, reason: "effort_unconfirmed",
				predicate: error instanceof ChatCdpTargetChanged ? "route_changed" : "evaluation_failed",
			};
		}
	};
	const attachmentDirectories: string[] = [];
	const attachMarkdown = async (
		prompt: string, baseline: Pick<ChatSnapshot, "document" | "claudeUrl">,
		diagnostic: {
			name: string; probeKey: string; selectedInput: number; trace: AttachmentTrace;
			onFile: (path: string, size: number) => void;
		},
	) => {
		const bytes = Buffer.from(prompt, "utf8");
		const directory = await mkdtemp(join(tmpdir(), "claude-brief-"));
		// A File selected through CDP can still be read after Chrome acknowledges the command.
		attachmentDirectories.push(directory);
		const { name } = diagnostic;
		const file = join(directory, name);
		await writeFile(file, bytes, { mode: 0o600 });
		diagnostic.onFile(file, bytes.length);
		const { result, exceptionDetails } = await command(() => client.Runtime.evaluate({
			expression: pageExpression(provider, `
				if (identity !== ${JSON.stringify(baseline.document)} ||
					location.href !== ${JSON.stringify(baseline.claudeUrl)} ||
					!(${CLAUDE_PATH}).test(location.pathname) ||
					dom.snapshot.composer !== "" || dom.snapshot.busy || dom.snapshot.draftAttachments.length)
					return null;
				const inputs = [...document.querySelectorAll(${JSON.stringify(CLAUDE_INSPECTION_INPUT)})];
				if (inputs.length !== 1 || inputs[0].files?.length !== 0) return null;
				const input = inputs[0];
				if ([...document.querySelectorAll('input[type="file"]')].indexOf(input) !== ${diagnostic.selectedInput}) return null;
				const key = Symbol.for(${JSON.stringify(diagnostic.probeKey)});
				const events = { input: 0, change: 0 };
				const onInput = () => { events.input++; };
				const onChange = () => { events.change++; };
				input.addEventListener("input", onInput, true);
				input.addEventListener("change", onChange, true);
				document[key] = {
					events, originalNodes: new WeakSet(document.querySelectorAll("*")),
					cleanup: () => {
						input.removeEventListener("input", onInput, true);
						input.removeEventListener("change", onChange, true);
						delete document[key];
					},
				};
				return input;
			`, undefined, options.expectedPath, options.guarded),
			returnByValue: false,
		}));
		if (exceptionDetails || !result.objectId || result.subtype === "null") {
			throw new ChatCdpCommandError("target_unavailable", "Could not resolve the Claude composer file input.");
		}
		const objectId = result.objectId;
		try {
			diagnostic.trace.setFileInputFiles = "error";
			await command(() => client.DOM.setFileInputFiles({ objectId, files: [file] }));
			diagnostic.trace.setFileInputFiles = "ok";
		} finally {
			await command(() => client.Runtime.releaseObject({ objectId })).catch(() => undefined);
		}
	};
	const inspectAttachment = async (): Promise<AttachmentInspection> => {
		if (provider !== "claude" || options.expectedPath !== "/new") {
			throw new ChatCdpCommandError("invalid_target", "Expected a guarded Claude new-chat tab.");
		}
		const name = "attachment-inspection.md";
		const probeKey = `chat-cdp-attachment-${randomUUID()}`;
		const trace: AttachmentTrace = {
			selectedInput: null, selectionReason: "composer_unavailable", setFileInputFiles: "not_attempted",
			events: null, addedNodes: [], alerts: [], observationMs: 0, cardText: [], stateChanges: [], tempFile: null,
		};
		type DraftState = AttachmentStructure & {
			cardCount: number; fileSeen: boolean; cardState: string | null; pending: boolean; emptyText: boolean;
		};
		type DraftInspection = {
			document: string; claudeUrl: string; draft: DraftState; fileInputs: AttachmentFileInput[];
			events: AttachmentTrace["events"]; addedNodes: AttachmentTrace["addedNodes"]; alerts: AttachmentAlert[];
			cardText: AttachmentCardText[];
		};
		let initial: Pick<ChatSnapshot, "document" | "claudeUrl"> | null = null;
		const inspect = (removeIfUnchanged?: DraftState) => evaluate<DraftInspection | null>(String.raw`
			const initial = ${JSON.stringify(initial)};
			if (initial && (identity !== initial.document || location.href !== initial.claudeUrl)) return null;
			const sourceRoot = dom.claudeComposerScope;
			const form = dom.composer?.closest("form");
			const root = sourceRoot ?? form ?? dom.composer?.parentElement;
			const probe = document[Symbol.for(${JSON.stringify(probeKey)})];
			const name = ${JSON.stringify(name)};
			const excluded = 'dialog, [role="dialog"], article, [data-testid="pane-scroller"]';
			const size = /^\d[\d,.]*\s*(?:[kmgt]i?b|b|bytes?|characters?)$/i;
			const redactAttribute = value => value?.replace(
				/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|\b[a-f0-9]{32,}\b|https?:\/\/\S+/gi, "[redacted]",
			) ?? null;
			const entries = [];
			const visit = (node, path) => {
				if (node.matches(excluded)) return;
				entries.push({ node, path });
				for (const [index, child] of Array.from(node.children).entries()) visit(child, [...path, index]);
			};
			if (root) visit(root, []);
			const cardSelector = '[data-testid="attachment-chip"], [data-testid="file-thumbnail"], [data-testid="file-card"], [data-filename]';
			const cards = entries.map(({ node }) => node).filter(node =>
				node.matches(cardSelector) && visible(node) && !node.parentElement?.closest(cardSelector));
			const directText = node => Array.from(node.childNodes)
				.filter(child => child.nodeType === 3).map(child => (child.textContent ?? "").trim()).filter(Boolean);
			const matchingName = node => directText(node).includes(name) ||
				["data-filename", "title", "aria-label"].some(attribute => node.getAttribute(attribute) === name);
			const named = entries.filter(({ node }) => matchingName(node));
			const card = cards.length === 1 && named.length > 0 && named.every(({ node }) => cards[0].contains(node))
				? cards[0] : null;
			const buttons = entries.filter(({ node }) => node.matches('button, [role="button"]'));
			const attributes = (node, pattern) => Object.fromEntries(Array.from(node.attributes)
				.filter(({ name }) => pattern.test(name)).map(({ name, value }) => [name, redactAttribute(value)]));
			const describe = ({ node, path }) => ({
				path, tag: node.localName, role: redactAttribute(node.getAttribute("role")),
				attributes: attributes(node, /^(?:data-|aria-)|^title$/),
				text: directText(node).map(text => text === name || size.test(text) ? text : "[redacted]"),
			});
			const fileInputs = Array.from(document.querySelectorAll('input[type="file"]')).map((node, index) => ({
				index,
				insideComposer: Boolean(root?.contains(node)),
				insideComposerForm: Boolean(form?.contains(node)),
				insideComposerRegion: Boolean(sourceRoot?.contains(node)),
				accept: redactAttribute(node.getAttribute("accept")),
				multiple: node.hasAttribute("multiple"),
				hidden: !visible(node),
				display: getComputedStyle(node).display,
				attributes: attributes(node, /^(?:aria-|data-testid$)/),
				fileCount: node.files?.length ?? null,
				eligible: node.matches(${JSON.stringify(CLAUDE_INSPECTION_INPUT)}),
			}));
			const draft = {
				nodes: entries.map(describe),
				buttons: buttons.map(({ node, path }) => ({
					path, ariaLabel: redactAttribute(node.getAttribute("aria-label")),
					testId: redactAttribute(node.getAttribute("data-testid")), insideCard: Boolean(card?.contains(node) && node !== card),
				})),
				cardCount: cards.length, fileSeen: named.length > 0,
				cardState: redactAttribute(card?.getAttribute("data-state")),
				pending: dom.snapshot.busy || entries.some(({ node }) => visible(node) && node.matches(
					'[aria-busy="true"], [role="progressbar"], [data-state="pending"], [data-state="uploading"], [data-state="error"]',
				)),
				emptyText: dom.snapshot.composer === "",
			};
			const inspection = {
				document: identity, claudeUrl: location.href, draft, fileInputs,
				events: probe?.events ?? null,
				addedNodes: probe ? entries.filter(({ node }) => !probe.originalNodes.has(node)).map(describe) : [],
				cardText: Array.from(card?.querySelectorAll('[data-cds="Badge"], span[data-cds="FileName"], span[aria-hidden]') ?? [])
					.map(node => ({
						kind: node.matches('[data-cds="Badge"]') ? "badge" : node.matches('[data-cds="FileName"]') ? "file-name" : "aria-hidden",
						text: (node.textContent ?? "").trim().slice(0, 300),
					})),
				alerts: Array.from(document.querySelectorAll('[role="alert"], [role="status"], [aria-live], [data-sonner-toast], [data-testid*="toast" i]'))
					.filter(node => !node.closest(excluded + ', [contenteditable="true"]') &&
						(!dom.composer || !node.contains(dom.composer)) && !node.querySelector(excluded))
					.map(node => {
						const text = (node.textContent ?? "").trim();
						return {
							role: node.matches('[role="alert"]') ? "alert" : node.matches('[role="status"]') ? "status" : "live-region",
							textLength: text.length,
							...(node.matches('[role="alert"], [role="status"], [aria-live]') && { text: text.slice(0, 300) }),
						};
					}),
			};
			const expected = ${JSON.stringify(removeIfUnchanged ?? null)};
			if (!expected) return inspection;
			if (JSON.stringify(draft) !== JSON.stringify(expected) || !card || draft.pending || !draft.emptyText ||
				card.contains(dom.composer) || card.querySelector('input[type="file"], [data-testid="chat-input-send"]')) return null;
			const controls = buttons.map(({ node }) => node).filter(node =>
				card.contains(node) && node !== card && /remove|delete/i.test(node.getAttribute("aria-label") ?? ""));
			if (controls.length !== 1) return null;
			const control = controls[0];
			if (!control.matches("button") || !visible(control) || control.matches(':disabled, [aria-disabled="true"]') ||
				control === dom.send || (control.form && control.type !== "button") || control.hasAttribute("form")) return null;
			control.click();
			return inspection;
		`);
		const toSnapshot = (observation: DraftInspection | null): AttachmentSnapshot | null => observation && ({
			nodes: observation.draft.nodes, buttons: observation.draft.buttons, fileInputs: observation.fileInputs,
		});
		const tempFile: { path?: string } = {};
		let lastCardState: string | null = null;
		let before: AttachmentSnapshot | null = null;
		let after: AttachmentSnapshot | null = null;
		const evidence = () => ({ ...(after ?? before ?? { nodes: [], buttons: [], fileInputs: [] }), before, after, trace });
		const failed = (reason: "attachment_unconfirmed" | "attachment_remove_unconfirmed"): AttachmentInspection => ({
			...evidence(), state: "failed", reason, cleared: false,
		});
		const uploadFailed = (cleared: boolean): AttachmentInspection => ({
			...evidence(), state: "failed", reason: "attachment_failed", cleared,
		});
		try {
			const baseline = await inspect();
			before = toSnapshot(baseline);
			after = before;
			if (!baseline) return failed("attachment_unconfirmed");
			initial = { document: baseline.document, claudeUrl: baseline.claudeUrl };
			const eligible = baseline.fileInputs.filter(input => input.eligible);
			if (!baseline.draft.emptyText || baseline.draft.pending || baseline.draft.cardCount || baseline.draft.fileSeen) {
				trace.selectionReason = "composer_not_empty_or_idle";
			} else if (eligible.length !== 1) {
				trace.selectionReason = eligible.length ? "ambiguous_file_upload_inputs" : "file_upload_input_missing";
			} else if (eligible[0].fileCount !== 0) {
				trace.selectionReason = "file_upload_input_not_empty";
			} else {
				trace.selectedInput = eligible[0].index;
				trace.selectionReason = "single_empty_file_upload_input";
			}
			if (trace.selectedInput === null) return failed("attachment_unconfirmed");
			after = null;
			try {
				await attachMarkdown("# Synthetic attachment\n\n".padEnd(20_480, "."), initial, {
					name, probeKey, selectedInput: trace.selectedInput, trace,
					onFile: (path, sizeBytes) => {
						tempFile.path = path;
						trace.tempFile = { pathPattern: `[temp-dir]/claude-brief-[redacted]/${name}`, sizeBytes, retainedWhilePending: false };
					},
				});
			} catch {
				if (trace.setFileInputFiles === "not_attempted") trace.selectionReason = "input_or_upload_preparation_unconfirmed";
			}
			const added = new Map<string, AttachmentStructure["nodes"][number]>();
			const alerts = new Map<string, AttachmentAlert>();
			const cardText = new Map<string, AttachmentCardText>();
			let observationLimit = 10_000;
			let previous: DraftState | null = null;
			let settled: DraftState | null = null;
			const start = performance.now();
			while (trace.observationMs < observationLimit) {
				const current = await inspect();
				if (!current) break;
				after = toSnapshot(current);
				trace.events = current.events;
				for (const node of current.addedNodes) added.set(JSON.stringify(node), node);
				for (const alert of current.alerts) alerts.set(JSON.stringify(alert), alert);
				for (const item of current.cardText) cardText.set(JSON.stringify(item), item);
				trace.addedNodes = [...added.values()];
				trace.alerts = [...alerts.values()];
				trace.cardText = [...cardText.values()];
				const { draft } = current;
				if (draft.cardState && draft.cardState !== lastCardState) {
					const timestamp = new Date().toISOString();
					const tempFileExists = tempFile.path ? await stat(tempFile.path).then(
						() => true, (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? false : null,
					) : null;
					lastCardState = draft.cardState;
					trace.stateChanges.push({ state: draft.cardState, timestamp, tempFileExists });
				}
				if (draft.cardState === "pending") observationLimit = 60_000;
				settled = draft.fileSeen && !draft.pending && JSON.stringify(draft) === JSON.stringify(previous) ? draft : null;
				previous = draft;
				trace.observationMs = Math.round(performance.now() - start);
				if (settled || trace.setFileInputFiles === "not_attempted") break;
				if (trace.observationMs < observationLimit) await delay(1_000);
			}
			if (!settled || trace.setFileInputFiles !== "ok")
				return lastCardState === "failed" ? uploadFailed(false) : failed("attachment_unconfirmed");
			const removalUnconfirmed = () => lastCardState === "failed" ? uploadFailed(false) : failed("attachment_remove_unconfirmed");
			try {
				if (!(await inspect(settled))) return removalUnconfirmed();
				const deadline = performance.now() + 1_500;
				do {
					const current = await inspect();
					if (!current) break;
					if (JSON.stringify(current.draft) === JSON.stringify(baseline.draft) &&
						current.fileInputs.every(input => !input.eligible || input.fileCount === 0))
						return lastCardState === "failed" ? uploadFailed(true) : { ...evidence(), state: "inspected", cleared: true };
					await delay(250);
				} while (performance.now() < deadline);
			} catch {
				// A lost acknowledgement leaves the outcome uncertain. Never repeat the click.
			}
			return removalUnconfirmed();
		} catch {
			return lastCardState === "failed" ? uploadFailed(false) : failed("attachment_unconfirmed");
		} finally {
			if (lastCardState === "pending" && tempFile.path && trace.tempFile) {
				const directory = attachmentDirectories.indexOf(dirname(tempFile.path));
				if (directory >= 0) {
					attachmentDirectories.splice(directory, 1);
					trace.tempFile.retainedWhilePending = true;
				}
			}
			if (trace.selectedInput !== null) {
				await evaluate(`document[Symbol.for(${JSON.stringify(probeKey)})]?.cleanup(); return true;`, "() => null")
					.catch(() => undefined);
			}
		}
	};

	const pasteKey = `chat-cdp-paste-${randomUUID()}`;
	const pasteProbe = `document[Symbol.for(${JSON.stringify(pasteKey)})]`;
	let pasteUrl: string | undefined;
	const pasteClaude = async (prompt: string, baseline: ChatSnapshot): Promise<ChatSnapshot> => {
		pasteUrl = baseline.claudeUrl;
		type Start = { started: true } | { started: false; guard: ClaudePasteGuard };
		const start = () => evaluate<Start>(`
			const editor = dom.composer;
			const userKeys = ${JSON.stringify(JSON.stringify(baseline.users.map(({ key }) => key)))};
			const predicates = {
				...dom.snapshot.claudePasteReadiness,
				document_matches: identity === ${JSON.stringify(baseline.document)},
				route_matches: location.href === ${JSON.stringify(pasteUrl)},
				user_count_matches: dom.snapshot.users.length === ${baseline.users.length},
				user_keys_match: JSON.stringify(dom.snapshot.users.map(({ key }) => key)) === userKeys,
			};
			const refuse = reason => ({ started: false, guard: { reason, predicates } });
			if (!predicates.document_matches || !predicates.route_matches) return refuse("target_changed");
			if (!editor) return refuse("editor_missing");
			if (!predicates.scope_present) return refuse("composer_scope_missing");
			if (predicates.busy) return refuse("composer_busy");
			if (!predicates.composer_empty) return refuse("composer_not_empty");
			if (predicates.attachment_count) return refuse("existing_attachment");
			if (${pasteProbe}) return refuse("paste_already_started");
			if (!predicates.user_keys_match) return refuse("user_turns_changed");
			editor.focus();
			predicates.editor_focused = document.activeElement === editor;
			if (!predicates.editor_focused) return refuse("editor_focus_unconfirmed");
			const clipboard = new DataTransfer();
			clipboard.setData("text/plain", ${JSON.stringify(prompt)});
			const key = Symbol.for(${JSON.stringify(pasteKey)});
			const ownedPaste = new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true, composed: true });
			const probe = { userKeys, cards: null, initialAttachments: null, interrupted: false };
			const interrupt = event => {
				if (event !== ownedPaste && (event.type === "paste" || event.isTrusted)) probe.interrupted = true;
			};
			const events = ["paste", "drop", "click", "keydown"];
			for (const type of events) document.addEventListener(type, interrupt, true);
			document[key] = {
				probe,
				cleanup: () => {
					for (const type of events) document.removeEventListener(type, interrupt, true);
					delete document[key];
				},
			};
			editor.dispatchEvent(ownedPaste);
			return { started: true };
		`);
		let result = await start();
		if (!result.started && result.guard.reason === "editor_focus_unconfirmed") {
			try {
				await command(() => client.Page.bringToFront());
			} catch {
				throw new ClaudePasteGuardError({ ...result.guard, reason: "tab_activation_failed" });
			}
			result = await start();
		}
		if (!result.started) throw new ClaudePasteGuardError(result.guard);
		const deadline = performance.now() + 3_000;
		const readPaste = () => evaluate<ChatSnapshot | null>(`
			const probe = ${pasteProbe}?.probe;
			if (!probe || probe.interrupted || identity !== ${JSON.stringify(baseline.document)} ||
				location.href !== ${JSON.stringify(pasteUrl)} || !dom.claudeComposerScope ||
				JSON.stringify(dom.snapshot.users.map(({ key }) => key)) !== probe.userKeys) return null;
			if (!probe.cards && dom.claudeAttachmentNodes.length) {
				probe.cards = [...dom.claudeAttachmentNodes];
				probe.initialAttachments = JSON.stringify(dom.snapshot.draftAttachments);
			}
			return { ...dom.snapshot, document: identity, claudeUrl: location.href };
		`);
		let snapshot = await readPaste();
		while (snapshot?.claudePasteReadiness?.composer_empty && !snapshot.draftAttachments?.length && performance.now() < deadline) {
			await delay(100);
			snapshot = await readPaste();
		}
		if (!snapshot) throw new ChatCdpTargetChanged();
		return snapshot;
	};
	const clearClaudePaste = async () => {
		const checked = await evaluate<boolean>(`
			const probe = ${pasteProbe}?.probe;
			if (!probe || probe.interrupted || location.href !== ${JSON.stringify(pasteUrl)} ||
				JSON.stringify(dom.snapshot.users.map(({ key }) => key)) !== probe.userKeys ||
				!dom.claudeComposerScope || dom.snapshot.busy) return false;
			for (const [index, card] of dom.claudeAttachmentNodes.entries()) {
				const label = dom.snapshot.draftAttachments[index]?.paste?.label;
				if (!card.isConnected || !probe.cards?.includes(card) || !label?.startsWith("Pasted text")) continue;
				const controls = card.querySelectorAll("button[data-cds-attachment-remove]");
				const remove = controls.length === 1 ? controls[0] : null;
				if (!remove || !visible(remove) || remove.matches(':disabled, [aria-disabled="true"]') ||
					remove === dom.send || remove.getAttribute("aria-label") !== "Remove " + label ||
					(remove.form && remove.type !== "button") || remove.hasAttribute("form")) continue;
				remove.click();
			}
			return true;
		`);
		if (!checked) return false;
		const deadline = performance.now() + 1_500;
		do {
			const remaining = await evaluate<number | null>(`
				const probe = ${pasteProbe}?.probe;
				if (!probe || probe.interrupted || location.href !== ${JSON.stringify(pasteUrl)} ||
					JSON.stringify(dom.snapshot.users.map(({ key }) => key)) !== probe.userKeys) return null;
				return dom.claudeAttachmentNodes.length;
			`);
			if (remaining === null) return false;
			if (remaining === 0) return true;
			await delay(100);
		} while (performance.now() < deadline);
		return false;
	};
	const inspectClaudePaste = async (): Promise<PasteInspection> => {
		if (provider !== "claude" || options.expectedPath !== "/new") {
			throw new ChatCdpCommandError("invalid_target", "Expected a guarded Claude new-chat tab.");
		}
		const prompt = "Synthetic paste evidence.\n" + "Line A.\nLine B.\n\nLine D.\n".repeat(1_250);
		const baseline = await page.observe();
		let card: PasteInspection["card"] = null;
		let verified = false;
		let cleared = false;
		let pasteGuard: ClaudePasteGuard | undefined;
		try {
			const pasted = await pasteClaude(prompt, baseline);
			verified = Boolean(verifyClaudePaste(prompt, pasted));
			const observed = pasted.draftAttachments?.length === 1 ? pasted.draftAttachments[0]?.paste : undefined;
			if (observed) {
				const safeText = verified ? observed : { label: "[redacted]", preview: "[redacted]", lineCountText: null };
				card = await evaluate<PasteInspection["card"]>(String.raw`
					const [node] = dom.claudeAttachmentNodes;
					const probe = ${pasteProbe}?.probe;
					if (!node || probe?.interrupted || !probe?.cards?.includes(node) ||
						!(${matchesClaudeAttachment.toString()})(dom.snapshot.draftAttachments, ${JSON.stringify(observed)})) return null;
					const redact = value => value.replace(
						/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|\b[a-f0-9]{32,}\b|https?:\/\/\S+/gi, "[redacted]",
					);
					return {
						...${JSON.stringify(safeText)},
						nodes: [node, ...node.querySelectorAll("*")].map(element => ({
							tag: element.localName, role: element.getAttribute("role"),
							attributes: Object.fromEntries(Array.from(element.attributes)
								.filter(({ name }) => /^(?:data-|aria-)|^title$/.test(name))
								.map(({ name, value }) => [name, redact(value)])),
							text: element.textContent?.trim() ? "[redacted]" : "",
						})),
					};
				`);
			}
			if (!pasted.claudePasteReadiness?.composer_empty) await page.clearPrompt?.(prompt, baseline.document);
		} catch (error) {
			if (error instanceof ClaudePasteGuardError) pasteGuard = error.guard;
		} finally {
			if (await clearClaudePaste().catch(() => false)) {
				const after = await page.observe().catch(() => null);
				cleared = Boolean(after?.claudePasteReadiness?.composer_empty && after.draftAttachments?.length === 0 &&
					after.document === baseline.document && after.claudeUrl === baseline.claudeUrl);
			}
		}
		return verified && card && cleared ? { state: "inspected", cleared, card } : {
			state: "failed", reason: verified && card ? "attachment_remove_unconfirmed" : "attachment_unconfirmed", cleared, card,
			...(pasteGuard && { paste_guard: pasteGuard }),
		};
	};
	let attachedState: ChatStateInspection | undefined;
	// Only confirmation reads can follow a new-chat URL after a dispatch.
	const conversation = !options.guarded ? undefined
		: provider === "claude" && options.expectedPath === "/new" ? CLAUDE_CONVERSATION
		: provider === "chatgpt" && options.expectedPath === "/" ? CHATGPT_CONVERSATION
		: undefined;
	let dispatchDocument: string | undefined;
	let boundConversationId: string | undefined;
	let conversationChanged = false;
	const expectedConversation = options.guarded && (
		(provider === "chatgpt" && CHATGPT_CONVERSATION.test(options.expectedPath ?? "")) ||
		(provider === "claude" && CLAUDE_CONVERSATION.test(options.expectedPath ?? ""))
	);
	const observe = (signal?: AbortSignal, confirmation?: { document: string; conversation: RegExp }) => evaluate<ChatSnapshot>(
		`return { ...dom.snapshot, document: identity${confirmation || expectedConversation ? ", conversationPath: location.pathname" : ""}${provider === "chatgpt" ? ", composerDiagnostic: dom.composerDiagnostic, viewportCollapsed" : ""}${provider === "claude" ? ", claudeUrl: location.href" : ""}${options.guarded ? ', action: dom.action === "click" ? "click" : null' : ""} };`,
		undefined, signal, confirmation,
	);

	const page: AttachedChatPage = {
		reload: async () => {
			const pathname = new URL(tab.url).pathname;
			const document = await evaluate<string | null>(
				`return location.pathname === ${JSON.stringify(pathname)} ? identity : null;`, "() => null",
			);
			if (document === null) throw new ChatCdpTargetChanged();
			reloadPath = pathname;
			await command(() => reloadAndSettle(client, {
				waitForDocumentReady: false,
				mutationSource: "chat-cdp:rescan",
			}));
			return document;
		},
		model: provider === "claude" ? claudeModel : undefined,
		effort: provider === "chatgpt" ? effort : provider === "claude" ? claudeEffort : undefined,
		inspectState: async () => {
			if (attachedState) return attachedState;
			const chatgpt = provider === "chatgpt";
			const modelSelector = chatgpt
				? 'button[aria-label="Select ChatGPT model"][aria-haspopup="menu"]'
				: 'button[aria-label^="Model: "]';
			const composerSelector = chatgpt
				? '#prompt-textarea, textarea[name="prompt-textarea"], textarea[aria-label="Message ChatGPT"]'
				: CHAT_CDP_PROVIDERS.claude.selectors.composer.join(", ");
			return evaluate<ChatStateInspection>(`
				const models = [...document.querySelectorAll(${JSON.stringify(modelSelector)})].filter(visible);
				const model = models.length === 1 ? models[0] : null;
				const composers = document.querySelectorAll(${JSON.stringify(composerSelector)});
				const composer = composers.length === 1 ? composers[0] : null;
				return {
					provider: ${JSON.stringify(provider)},
					model_label: model ? ${chatgpt ? 'model.innerText.trim()' : 'model.getAttribute("aria-label").slice("Model: ".length)'} : null,
					effort_label: null,
					composer_length: composer ? (composer.matches("textarea") ? composer.value : composer.innerText).length : null,
				};
			`, "() => null");
		},
		inspectEffort: async () => {
			if (provider !== "chatgpt") throw new ChatCdpCommandError("invalid_target", "Expected a ChatGPT effort popup.");
			const document = await evaluate<string>("return identity;", "() => null");
			let inspection: EffortInspection | undefined;
			const result = await effort(0, document, "inspect", undefined, (value) => { inspection = value; });
			if (result.reason || !inspection) throw new ChatCdpCommandError(
				result.reason === "effort_unavailable" ? result.reason : "effort_unconfirmed",
				"Could not inspect and close the effort popup.",
			);
			return inspection;
		},
		inspectMenu: inspectClaudeMenu,
		inspectAttachment: (mode) => mode === "upload" ? inspectAttachment() : inspectClaudePaste(),
		pasteClaude: provider === "claude" ? pasteClaude : undefined,
		clearClaudePaste: provider === "claude" ? clearClaudePaste : undefined,
		inspect: () => evaluate("return dom;", inspectChatTurns.toString()),
		observe,
		observeConfirmation: conversation ? async (signal) => {
			if (!dispatchDocument) throw new ChatCdpTargetChanged();
			if (conversationChanged) throw new ChatCdpTargetChanged();
			const snapshot = await observe(signal, { document: dispatchDocument, conversation });
			const id = snapshot.conversationPath?.split("/")[2]?.toLowerCase();
			if (!id) throw new ChatCdpTargetChanged();
			if (boundConversationId && boundConversationId !== id) {
				conversationChanged = true;
				throw new ChatCdpTargetChanged();
			}
			boundConversationId = id;
			return snapshot;
		} : undefined,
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
				`, undefined, undefined, "insertion");
				return;
			}
			const insertion = await evaluate<boolean | "viewport_collapsed">(`
				if (identity !== ${JSON.stringify(identity)} ||
					(${JSON.stringify(pasteUrl ?? effortUrl ?? modelUrl)} !== undefined && location.href !== ${JSON.stringify(pasteUrl ?? effortUrl ?? modelUrl)})) {
					throw Error("Composer changed");
				}
				if (viewportCollapsed) return "viewport_collapsed";
				if (!dom.composer || dom.snapshot.busy ||
					${pasteUrl !== undefined ? "!dom.snapshot.claudePasteReadiness?.composer_empty" : 'dom.snapshot.composer !== ""'}) {
					throw Error("Composer changed");
				}
				${pasteUrl !== undefined ? `
					const probe = ${pasteProbe}?.probe;
					if (!probe || probe.interrupted || !probe.cards?.includes(dom.claudeAttachmentNodes[0]) ||
						JSON.stringify(dom.snapshot.draftAttachments) !== probe.initialAttachments ||
						JSON.stringify(dom.snapshot.users.map(({ key }) => key)) !== probe.userKeys)
						throw Error("Paste evidence changed before typing");
				` : ""}
				dom.composer.focus();
				if (document.activeElement !== dom.composer) throw Error("Composer is not focused");
				${options.guarded ? `
					if (location.origin !== ${JSON.stringify(origin)} || location.pathname !== ${JSON.stringify(options.expectedPath)})
						return { chatCdpTargetChanged: true };
					return document.execCommand("insertText", false, ${JSON.stringify(prompt)});
				` : "return true;"}
			`, undefined, undefined, options.guarded ? "insertion" : undefined);
			if (insertion === "viewport_collapsed") return insertion;
			if (options.guarded) {
				onInsert();
				if (!insertion) throw new ChatCdpCommandError("target_unavailable", "Could not insert text into the guarded composer.");
				return;
			}
			await command(() => {
				onInsert();
				return client.Input.insertText({ text: prompt });
			}, undefined, true);
		},
		clearPrompt: (prompt, originalDocument) => evaluate<boolean>(`
			const editor = dom.composer;
			if (identity !== ${JSON.stringify(originalDocument)} || !editor ||
				(${JSON.stringify(pasteUrl ?? effortUrl ?? modelUrl)} !== undefined &&
					location.href !== ${JSON.stringify(pasteUrl ?? effortUrl ?? modelUrl)}) ||
				(${JSON.stringify(pasteUrl)} !== undefined && (!${pasteProbe} || ${pasteProbe}.probe.interrupted))) return false;
			const expected = ${JSON.stringify(prompt)};
			// A stale rendered-text read can be empty while the exact inserted
			// text is still in the editor. Do not infer ownership across elements.
			const exactPlainDraft = ${provider === "chatgpt"} && dom.snapshot.composer === "" &&
				!dom.snapshot.busy && editor.children.length === 0 && editor.textContent === expected;
			if (dom.snapshot.composer !== expected && !exactPlainDraft) return false;
			if (editor.tagName === "TEXTAREA") {
				Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor, "");
			} else {
				if (!editor.isContentEditable && editor.getAttribute("contenteditable") !== "true") return false;
				editor.textContent = "";
			}
			editor.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "deleteContentBackward" }));
			return editor.tagName === "TEXTAREA" ? editor.value === "" : editor.textContent === "";
		`),
		dispatch: async (action, prompt, baseline, attachment) => {
			const newest = baseline.users.at(-1);
			const userChanged = baseline.dots
				? `dom.snapshot.users.at(-1)?.key !== ${JSON.stringify(newest?.key)} ||
					dom.snapshot.users.at(-1)?.text !== ${JSON.stringify(newest?.text)}`
				: `JSON.stringify(dom.snapshot.users) !== ${JSON.stringify(JSON.stringify(baseline.users))}`;
			if (conversation && action === "click") dispatchDocument = baseline.document;
			const dispatched = await evaluate<boolean>(`
				${attachment ? `
					const probe = ${pasteProbe}?.probe;
					if (identity !== ${JSON.stringify(baseline.document)} || location.href !== ${JSON.stringify(pasteUrl)} ||
						!probe || probe.interrupted || !probe.cards?.includes(dom.claudeAttachmentNodes[0]) ||
						dom.snapshot.composer !== ${JSON.stringify(prompt)} ||
						!(${matchesClaudeAttachment.toString()})(dom.snapshot.draftAttachments, ${JSON.stringify(attachment)})) return false;
				` : ""}
				if (identity !== ${JSON.stringify(baseline.document)} ||
					(${JSON.stringify(pasteUrl ?? effortUrl ?? modelUrl)} !== undefined && location.href !== ${JSON.stringify(pasteUrl ?? effortUrl ?? modelUrl)}) || dom.action !== ${JSON.stringify(action)} ||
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
			`).catch((error: unknown) => {
				if (error instanceof ChatCdpTargetChanged || error instanceof ChatCdpCommandError) dispatchDocument = undefined;
				throw error;
			});
			if (!dispatched) {
				dispatchDocument = undefined;
				return false;
			}
			if (action === "enter") {
				if (conversation) dispatchDocument = baseline.document;
				await dispatchComposerEnter({
					dispatchKeyEvent: (event) => command(() => client.Input.dispatchKeyEvent(event)),
				});
			}
		},
		forceFrame: async (signal) => {
			const readWidth = () => evaluate<number>("return globalThis.innerWidth;", "() => null", signal);
			const widthBefore = await readWidth();
			await command(() => client.Page.captureScreenshot({
				format: "jpeg",
				quality: 1,
				fromSurface: true,
			}), signal);
			const widthAfter = await readWidth();
			if (widthBefore > 1 && widthAfter <= 1) {
				throw new ChatCdpCommandError("viewport_collapsed", "The viewport collapsed during frame capture.");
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
	const navigateVisible = async (destination: string) => {
		const atDestination = () => evaluate<boolean>(
			`return location.pathname === ${JSON.stringify(destination)};`, "() => null",
		);
		if (await atDestination()) return;
		await command(() => client.Page.bringToFront());
		const findControl = (kind: "destination" | "open") => evaluate<Point | null>(`
			const destination = ${JSON.stringify(destination)};
			const controls = ${kind === "open" ? `
				[...document.querySelectorAll('button[data-testid="open-sidebar-button"], button[aria-label="Open sidebar"], button[aria-label="Expand sidebar"]')]
			` : `
				[...document.querySelectorAll('a[href], button')].filter(node => {
					const inSidebar = node.closest('nav, #stage-slideover-sidebar, [data-testid="sidebar"]');
					if (node.matches('a[href]') && inSidebar) {
						const url = new URL(node.getAttribute('href'), location.href);
						return url.origin === location.origin && url.pathname === destination && !url.search && !url.hash;
					}
					return destination.startsWith('/dots/') && node.matches('button') && !node.closest('article') && (
						(node.hasAttribute('data-sidebar-destination') && node.hasAttribute('data-sidebar-cycle-item') &&
							node.innerText.trim() === 'Derpy') ||
						(inSidebar && (node.getAttribute('aria-label') || '').startsWith('Open Derpy'))
					);
				})
			`};
			const candidates = controls.filter(node =>
				visible(node) && !node.disabled && node.getAttribute('aria-disabled') !== 'true');
			if (candidates.length > 1) throw Error("Ambiguous sidebar control");
			if (!candidates.length) return null;
			${pointHelper}
			const node = candidates[0];
			const point = center(node);
			return point && node.contains(document.elementFromPoint(point.x, point.y)) ? point : null;
		`, "() => null");

		let point = await findControl("destination");
		if (!point) {
			const opened = await findControl("open");
			if (!opened)
				throw new ChatCdpCommandError("target_unavailable", "The exact sidebar destination is unavailable.");
			await mouseGesture(opened);
			const deadline = performance.now() + 3_000;
			do {
				point = await findControl("destination");
				if (point) break;
				await delay(100);
			} while (performance.now() < deadline);
		}
		if (!point)
			throw new ChatCdpCommandError("target_unavailable", "The exact sidebar destination is unavailable.");
		await mouseGesture(point);
		const deadline = performance.now() + 10_000;
		do {
			try {
				if (await atDestination()) return;
			} catch (error) {
				// A document replacement can briefly invalidate the attached execution context.
				if (!(error instanceof ChatCdpCommandError)) throw error;
			}
			await delay(100);
		} while (performance.now() < deadline);
		throw new ChatCdpCommandError("target_unavailable", "The sidebar click did not reach the configured chat.");
	};
	const collapsedViewportError = () => new ChatCdpCommandError("viewport_collapsed", "ChatGPT viewport or composer has collapsed.");
	const useSelectedPage = async () => {
		if (requiresReady) {
			const deadline = new AbortController();
			const timer = setTimeout(() => deadline.abort(), 10_000);
			let predicates: ChatPredicates = { observation_available: false, target_ready: false };
			try {
				if (provider === "chatgpt") {
					if (await evaluate<boolean>("return viewportCollapsed;", undefined, deadline.signal))
						throw collapsedViewportError();
				} else {
					await evaluate("return true;", "() => null", deadline.signal);
				}
				await command(() => client.Page.bringToFront(), deadline.signal);
				while (!deadline.signal.aborted) {
					const snapshot = await page.observe(deadline.signal);
					if (snapshot.viewportCollapsed) throw collapsedViewportError();
					predicates = chatReadiness(snapshot);
					if (predicates.target_ready && !deadline.signal.aborted) break;
					await delay(100, undefined, { signal: deadline.signal });
				}
			} catch (error) {
				if (error instanceof ChatCdpTargetChanged ||
					(error instanceof ChatCdpCommandError && error.reason === "viewport_collapsed")) throw error;
				throw new ChatCdpCommandError("target_not_ready", "Could not establish chat target readiness.", predicates);
			} finally {
				clearTimeout(timer);
			}
			if (deadline.signal.aborted || !predicates.target_ready) {
				throw new ChatCdpCommandError("target_not_ready", "Chat target did not become visible with a composer.", {
					...predicates, target_ready: false,
				});
			}
		} else if (options.activateForMenus && provider !== "superhuman") {
			try {
				await command(() => client.Page.bringToFront());
			} catch {
				throw new ChatCdpCommandError("target_unavailable", "Could not activate the selected chat page.");
			}
		}
		return use(page, tab.id);
	};
	try {
		if (options.rendererViewport) await preflightRendererViewport();
		if (!requiresReady || target !== "current" || options.visibleDestination) {
			// The state read includes the same origin check as the standalone preflight.
			if (options.inspectStateOnAttach) attachedState = await page.inspectState();
			else await evaluate("return true;", "() => null");
		}
		if (options.visibleDestination) {
			if (provider !== "chatgpt" || !options.tabId || target !== "current")
				throw new ChatCdpCommandError("invalid_target", "Visible navigation requires an exact retained ChatGPT tab.");
			await navigateVisible(options.visibleDestination);
		}
		if (target !== "current") {
			const expected = target === "new"
				? new URL(provider === "claude" ? "/new" : "/", origin)
				: target as URL;
			const atExpectedPath = `location.pathname.replace(/\\/$/, "") === ${JSON.stringify(expected.pathname.replace(/\/$/, ""))}`;
			if (
				target !== "new" &&
				(await evaluate<boolean>(`return ${atExpectedPath};`, "() => null"))
			) {
				return await useSelectedPage();
			}
			const previous = await page.observe();
			if (requiresReady && previous.viewportCollapsed) throw collapsedViewportError();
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
							${atExpectedPath} && (dom.snapshot.composer !== null || (${Boolean(requiresReady)} && viewportCollapsed));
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
		return await useSelectedPage();
	} finally {
		if (pasteUrl !== undefined) {
			// A successful send can move /new to /chat on the same document.
			await command(() => client.Runtime.evaluate({
				expression: pageExpression(provider, `${pasteProbe}?.cleanup(); return true;`, "() => null"),
				returnByValue: true,
			})).catch(() => undefined);
		}
		await client.close().catch(() => undefined);
		for (const directory of attachmentDirectories) {
			await rm(directory, { recursive: true, force: true }).catch(() => {
				// A filesystem cleanup error cannot invalidate an already-confirmed send.
				console.error(JSON.stringify({ state: "attachment_cleanup_failed" }));
			});
		}
	}
}
