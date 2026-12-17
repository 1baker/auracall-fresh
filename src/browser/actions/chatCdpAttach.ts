import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import CDP from "../cdp.js";
import { withCdpCommandTimeout } from "../../../packages/browser-service/src/guardedCdp.js";
import {
	CHAT_CDP_PROVIDERS,
	CLAUDE_MODELS,
	type ChatCdpProvider,
	type EffortResult,
	type EffortPredicate,
	type ModelStep,
	chatDom,
	chatReadiness,
	ChatCdpTargetChanged,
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
const CLAUDE_PATH = /^(?:\/new|\/chat\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i;
const SUPERHUMAN = CHAT_CDP_PROVIDERS.superhuman.origin;
const SUPERHUMAN_TASK = /^\/tasks\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/?$/i;
const HOST = "127.0.0.1";

type ClaudeMenuItem = { role: "menuitem" | "menuitemradio"; text: string };
type AttachedChatPage = ChatPage & {
	inspect(): Promise<ChatTurnStructure[]>;
	inspectMenu(): Promise<ClaudeMenuItem[]>;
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
	| "invalid_receipt"
	| "shared_chat_tab_invalid"
	| "shared_tab_owned_by_hub"
	| "target_not_found"
	| "ambiguous_target"
	| "target_not_ready"
	| "target_unavailable"
	| "connection_failed";

export class ChatCdpCommandError extends Error {
	constructor(
		readonly reason: CommandFailure,
		message: string,
		readonly predicates?: ChatPredicates,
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

function pageExpression(provider: ChatCdpProvider, body: string, scanner = chatDom.toString(), expectedPath?: string, guarded = false): string {
	const { origin, selectors } = CHAT_CDP_PROVIDERS[provider];
	return `(() => {
		if (location.origin !== ${JSON.stringify(origin)}) ${guarded ? "return { chatCdpTargetChanged: true };" : 'throw Error("Chat target changed");'}
		${provider === "superhuman" ? `if (location.pathname !== "/" && !${SUPERHUMAN_TASK}.test(location.pathname)) throw Error("Chat target changed");` : ""}
		${expectedPath ? `if (location.pathname !== ${JSON.stringify(expectedPath)}) ${guarded ? "return { chatCdpTargetChanged: true };" : 'throw Error("Chat path changed");'}` : ""}
		const identity = String(performance.timeOrigin);
		const __name = (value) => value;
		const visible = (node) => {
			const rect = node.getBoundingClientRect();
			const style = getComputedStyle(node);
			return rect.width > 0 && rect.height > 0 && style.visibility === "visible" &&
				style.display !== "none" && !node.closest("[hidden], [inert], [aria-hidden=true]");
		};
		const dom = (${scanner})(document, visible, ${JSON.stringify(selectors)},
			${provider === "chatgpt"} && location.pathname.startsWith("/dots/"), (${findChatTurns.toString()}), ${guarded});
		${body}
	})()`;
}

/** Attach to a single existing page. Releasing the client only disconnects its socket. */
export async function withChatCdpPage<T>(
	options: { port: number; target: ChatTarget; tabId?: string; provider?: ChatCdpProvider; activateForMenus?: boolean; requireReady?: boolean; refuseTabId?: string; expectedPath?: string; guarded?: boolean; visibleDestination?: string },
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
				expression: pageExpression(provider, body, scanner, options.expectedPath, options.guarded),
				returnByValue: true,
				awaitPromise: false,
			}),
			signal,
		);
		if (result.exceptionDetails || result.result.value === undefined)
			throw new ChatCdpCommandError("target_unavailable", "Chat page evaluation failed.");
		if (options.guarded && result.result.value?.chatCdpTargetChanged === true) throw new ChatCdpTargetChanged();
		return result.result.value as R;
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
	let effortUrl: string | undefined;
	const evaluateEffort = async <R>(body: string, scanner?: string): Promise<R> => {
		const result = await evaluate<R | "route_changed">(body, scanner);
		if (result === "route_changed") throw new ChatCdpTargetChanged();
		return result;
	};
	// Bind effort proof to the URL as well as the document. ChatGPT changes
	// conversation routes without replacing the document.
	let effortSelection: { range: number; index: number; label: string | null } | undefined;
	const effort: NonNullable<ChatPage["effort"]> = async (target, originalDocument, mode, probe) => {
		if (mode === "set") effortSelection = undefined;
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
			range: null as number | null, targetIndex: null as number | null, targetLabel: null as string | null,
			predicate: null as EffortPredicate | null, proven: false, locked: false, limited: false, start: null as Point | null, end: null as Point | null,
		};
		const report = () => probe?.({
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
			const opening = await evaluateEffort<{ url: string; composerFocused: boolean; buttonVisible: boolean; buttonEnabled: boolean; openAt: Point | null }>(`
				${guard}
				${controls}
				const buttonEnabled = Boolean(button && !button.disabled && button.getAttribute("aria-disabled") !== "true");
				if (!buttonEnabled) return { url: location.href, composerFocused: false, buttonVisible: buttons.length > 0, buttonEnabled };
				const composerFocused = Boolean(dom.composer && document.activeElement === dom.composer);
				${pointHelper}
				return { url: location.href, composerFocused, buttonVisible: true, buttonEnabled,
					openAt: button.getAttribute("aria-expanded") !== "true" ? center(button) : null };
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
			if (opening.openAt) await mouseGesture(opening.openAt);
			const scan = async () => {
				snapshot = await evaluateEffort<typeof snapshot>(`
				${guard}
				if (location.href !== ${JSON.stringify(session?.url)}) return "route_changed";
				${controls}
				const popupSelector = '[data-radix-popper-content-wrapper], [role="menu"]';
				const controlledId = button?.getAttribute("aria-controls");
				const popovers = controlledId ? [document.getElementById(controlledId)].filter(Boolean) :
					[...document.querySelectorAll(popupSelector)].filter(node => !node.parentElement?.closest(popupSelector));
				const expanded = button?.getAttribute("aria-expanded") === "true";
				// The owned Radix thumb can have no layout box and can be
				// excluded from the accessibility tree while still accepting focus.
				const sliders = expanded
					? popovers.flatMap(popup => [...popup.querySelectorAll('[role="slider"]')].filter(node =>
						!node.closest("[hidden], [inert]") &&
						(controlledId || !node.closest("[aria-hidden=true]")) &&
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
					return match ? [{ ordinal: Number(match[1]), count: Number(match[2]),
						label: label.slice(0, match.index).replace(/,?\\s*$/, "").trim().toLowerCase() }] : [];
				});
				const positions = new Set(rows.map(row => row.ordinal));
				const stops = range === 5 ? [...owner.querySelectorAll("[data-value]")].filter(node =>
					visible(node) && /^[0-5]$/.test(node.getAttribute("data-value") ?? "")) : [];
				const indexOf = node => Number(node.getAttribute("data-value"));
				const labelOf = node => text(node).toLowerCase();
				const requested = ${target};
				const semantic = range === 5 && ${mode === "set" || mode === "verify"};
				const candidates = stops.filter(node => {
					if (semantic && requested === 3) return ["extra high", "heavy"].includes(labelOf(node));
					if (semantic && requested === 4) return labelOf(node) === "max";
					return indexOf(node) === requested;
				});
				const stop = candidates.length === 1 ? candidates[0] : null;
				const targetIndex = range === 5 ? (stop ? indexOf(stop) : null) : requested;
				const targetLabel = stop ? labelOf(stop) : null;
				const selected = stops.filter(node => indexOf(node) === value);
				const selectedLabels = new Set(rows.map(row => row.label));
				let predicate = null;
				if (range === null) predicate = "slider_range";
				else if (value === null) predicate = "slider_value";
				else if (positions.size === 0) predicate = "ordinal_missing";
				else if (positions.size !== 1 || !positions.has(value + 1) ||
					rows.some(row => row.count !== range + 1)) predicate = "ordinal_mismatch";
				else if (range === 5 && (targetIndex === null || !targetLabel || targetLabel === "pro" ||
					stops.filter(node => indexOf(node) === targetIndex).length !== 1 ||
					selected.length !== 1 || !labelOf(selected[0]) ||
					selectedLabels.size !== 1 || !selectedLabels.has(labelOf(selected[0])))) predicate = "label_mismatch";
				const locked = Boolean(slider && (disabled(slider) ||
					[...popup.querySelectorAll('[data-value="' + targetIndex + '"]')].some(node => visible(node) && disabled(node))));
				const limited = requested === 4 && labels.some(node => /^Usage limit reached\\b/i.test(text(node)));
				${pointHelper}
				const thumb = slider?.getBoundingClientRect();
				const track = slider?.parentElement?.closest('[data-orientation="horizontal"]');
				const rail = track?.getBoundingClientRect();
				let start = null, end = null;
				if (value !== null && targetIndex !== null && rail?.width > (thumb?.width ?? 0) && rail.height > 0) {
					const y = rail.top + rail.height / 2;
					const xAt = index => rail.left + Math.max(0.5, Math.min(rail.width - 0.5,
						rail.width * (getComputedStyle(track).direction === "rtl" ? range - index : index) / range));
					start = center(slider) ?? { x: xAt(value), y };
					end = { x: xAt(targetIndex), y };
				}
				return { expanded, sliderFound: Boolean(slider), value, range, targetIndex, targetLabel,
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
				const current = await sample(mode === "verify" ? effortSelection?.index : undefined);
				if (!current.sliderFound) return fail(current.expanded ? "slider_missing" : "menu_not_expanded",
					mode === "set" ? "effort_unavailable" : "effort_unconfirmed");
				if (current.predicate) return fail(current.predicate);
				const { range, targetIndex, targetLabel } = current;
				if (range === null || targetIndex === null || current.value === null) return fail("slider_value");
				const unchangedTarget = (next: typeof snapshot) =>
					next.range === range && next.targetIndex === targetIndex && next.targetLabel === targetLabel;
				if (effortSelection && mode !== "set" && range !== effortSelection.range) return fail("slider_range");
				if (mode === "verify" && (!effortSelection || targetIndex !== effortSelection.index || targetLabel !== effortSelection.label))
					return fail("label_mismatch");
				if (mode === "verify" && current.value !== targetIndex) return fail("selection_changed");
				if (range === 5 && current.locked)
					return current.limited ? fail("usage_limited", "effort_limited") : fail("locked", "effort_unavailable");
				let confirmed = current;
				if (current.value !== targetIndex) {
					if (!current.start || !current.end) return fail("slider_geometry_unconfirmed");
					if (mode === "set") {
						previous = current.value;
						effortSelection = { range, index: targetIndex, label: targetLabel };
					}
					// Avoid a midway pointer sample on a different six-stop detent.
					await mouseGesture(current.start, current.end, 0, range === 4);
					confirmed = await sample(targetIndex);
					if (confirmed.locked && (range === 5 || confirmed.value === current.value)) {
						return confirmed.limited ? fail("usage_limited", "effort_limited", "usage_limit") :
							fail("locked", "effort_unavailable", "target_locked");
					}
					if (!confirmed.sliderFound) return fail("slider_missing");
					if (confirmed.predicate) return fail(confirmed.predicate);
					if (!unchangedTarget(confirmed)) return fail("label_mismatch");
					if (confirmed.value !== targetIndex) return fail("selection_changed", "effort_unconfirmed", "drag_unconfirmed");
				}
				if (confirmed.limited && (mode === "set" || mode === "verify")) return fail("usage_limited", "effort_limited", "usage_limit");
				if (mode === "set") effortSelection = { range, index: targetIndex, label: targetLabel };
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
				await evaluateEffort(`
					${guard}
					${controls}
					if (location.href !== ${JSON.stringify(session.url)}) return "route_changed";
					if (!button ||
						button.getAttribute("aria-expanded") === "true") throw Error("Effort menu remains open");
					if (${session.composerFocused}) dom.composer?.focus();
					return true;
				`);
			} catch (error) {
				if (!result.reason) result = fail(error instanceof ChatCdpTargetChanged ? "route_changed" : "menu_close_unconfirmed");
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
				items: ${name === undefined} ? entries.map(node => ({ role: node.getAttribute("role"), text: text(node) })) : [] };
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
	const page: AttachedChatPage = {
		model: provider === "claude" ? claudeModel : undefined,
		effort: provider === "chatgpt" ? effort : provider === "claude" ? claudeEffort : undefined,
		inspectMenu: inspectClaudeMenu,
		inspect: () => evaluate("return dom;", inspectChatTurns.toString()),
		observe: (signal) => evaluate<ChatSnapshot>(
			`return { ...dom.snapshot, document: identity${options.guarded ? ', action: dom.action === "click" ? "click" : null' : ""} };`,
			undefined, signal,
		),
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
			const insertion = await evaluate<boolean>(`
				if (identity !== ${JSON.stringify(identity)} ||
					(${JSON.stringify(effortUrl ?? modelUrl)} !== undefined && location.href !== ${JSON.stringify(effortUrl ?? modelUrl)}) || !dom.composer || dom.snapshot.composer !== "" || dom.snapshot.busy) {
					throw Error("Composer changed");
				}
				dom.composer.focus();
				if (document.activeElement !== dom.composer) throw Error("Composer is not focused");
				${options.guarded ? `
					if (location.origin !== ${JSON.stringify(origin)} || location.pathname !== ${JSON.stringify(options.expectedPath)})
						return { chatCdpTargetChanged: true };
					return document.execCommand("insertText", false, ${JSON.stringify(prompt)});
				` : "return true;"}
			`);
			if (options.guarded) {
				onInsert();
				if (!insertion) throw new ChatCdpCommandError("target_unavailable", "Could not insert text into the guarded composer.");
				return;
			}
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
				if (identity !== ${JSON.stringify(baseline.document)} ||
					(${JSON.stringify(effortUrl ?? modelUrl)} !== undefined && location.href !== ${JSON.stringify(effortUrl ?? modelUrl)}) || dom.action !== ${JSON.stringify(action)} ||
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
	const requiresReady = options.requireReady && provider !== "superhuman";
	const useSelectedPage = async () => {
		if (requiresReady) {
			const deadline = new AbortController();
			const timer = setTimeout(() => deadline.abort(), 10_000);
			let predicates: ChatPredicates = { observation_available: false, target_ready: false };
			try {
				await evaluate("return true;", "() => null", deadline.signal);
				await command(() => client.Page.bringToFront(), deadline.signal);
				while (!deadline.signal.aborted) {
					predicates = chatReadiness(await page.observe(deadline.signal));
					if (predicates.target_ready && !deadline.signal.aborted) break;
					await delay(100, undefined, { signal: deadline.signal });
				}
			} catch (error) {
				if (error instanceof ChatCdpTargetChanged) throw error;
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
		if (!requiresReady || target !== "current" || options.visibleDestination) {
			await evaluate("return true;", "() => null");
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
		return await useSelectedPage();
	} finally {
		await client.close().catch(() => undefined);
	}
}
