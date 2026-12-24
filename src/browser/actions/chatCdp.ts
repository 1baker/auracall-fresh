import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isAnswerNowPlaceholderText } from "./assistantResponse.js";

type ChatDomSelectors = {
	composer: readonly string[];
	send: readonly string[];
	stop: string;
	region: string;
	user: string;
	assistant: string;
	dots: { message: string; fittedText: string; busy: string };
	turn: string;
	terminal: string;
	completion: string;
	superhuman?: {
		thread: string;
		controls: string;
		allowedLabels: readonly string[];
		modePrefix: string;
	};
	chatgptTranscript?: true;
	transcript?: {
		idAttribute: string;
		pairAttribute: string;
		streaming: string;
		assistantMessage: string;
		userText: string;
		assistantText: string;
	};
};

export const CHAT_CDP_SELECTORS = {
	version: 2,
	composer: [
		'form[data-chatgpt-composer] [role="textbox"][contenteditable="true"]',
		'[role="textbox"][contenteditable="true"]',
		'#prompt-textarea, textarea[name="prompt-textarea"], textarea[aria-label="Message ChatGPT"]',
		'form [contenteditable="true"]',
	],
	send: [
		'button[aria-label="Send" i]',
		'button[data-testid="send-button"], button[data-testid*="composer-send"]',
	],
	stop: 'button[aria-label*="Stop" i], button[data-testid="stop-button"]',
	region: '[role="region"][aria-label="Conversation"]',
	user: '[data-user-message-bubble="true"], [data-message-author-role="user"], [data-turn="user"], [data-content-search-unit-key$=":user"]',
	assistant:
		'[data-response-body], [data-dil-response], [data-message-author-role="assistant"], [data-turn="assistant"], [data-content-search-unit-key$=":assistant"]',
	dots: {
		message: "[data-message-id][aria-describedby]",
		fittedText: '[data-fitted-message-text="true"]',
		busy: '[aria-busy="true"]',
	},
	turn: '[data-turn-key], [data-message-id], [data-testid^="conversation-turn"]',
	terminal: '[data-talvt-turn-state="complete"], [data-message-status="finished_successfully"]',
	completion:
		'button[aria-label="Copy" i], button[aria-label="Copy response" i], button[data-testid="copy-turn-action-button"]',
} as const;

export const CHAT_CDP_PROVIDERS = {
	chatgpt: { origin: "https://chatgpt.com", selectors: { ...CHAT_CDP_SELECTORS, chatgptTranscript: true } },
	claude: {
		origin: "https://claude.ai",
		selectors: {
			...CHAT_CDP_SELECTORS,
			composer: ['[contenteditable="true"].tiptap.ProseMirror[data-testid="chat-input"]'],
			send: ['button[data-testid="chat-input-send"]'],
			stop: 'article[data-transcript-row="true"][data-perf-row-streaming="true"]',
			region: '[data-testid="pane-scroller"]',
			user: 'article[data-transcript-row="true"][data-perf-row="human"][data-of]',
			assistant: 'article[data-transcript-row="true"][data-perf-row="assistant"][data-of]',
			turn: 'article[data-transcript-row="true"][data-of]',
			transcript: {
				idAttribute: "data-of",
				pairAttribute: "data-turn-key",
				streaming: "data-is-streaming",
				assistantMessage: '[data-cds="AssistantMessage"], [data-testid="assistant-message"]',
				userText: '[data-testid="user-message"]',
				assistantText: '[data-cds="Prose"]',
			},
		},
	},
	superhuman: {
		origin: "https://go.superhuman.com",
		selectors: {
			...CHAT_CDP_SELECTORS,
			composer: ['[data-testid="go-one-chat-input"] textarea[placeholder^="Chat with "]'],
			send: ['[data-testid="go-one-chat-input"] button[aria-label="Send message"]'],
			stop: '[data-testid="AssistantChatMessage"]:not([data-message-state="final"])',
			region: '[data-testid="chat-scrollport"]:is([role="log"], [role="region"])',
			user: 'div[data-testid="UserChatMessage"]',
			assistant: 'div[data-testid="AssistantChatMessage"]',
			superhuman: {
				thread: '[data-testid="chat-messages"]',
				controls: 'button, [role="button"], a[href], input',
				allowedLabels: ["Copy prompt", "Copy", "Good response", "Bad response"],
				modePrefix: "Approval mode: ",
			},
		},
	},
} satisfies Record<string, { origin: string; selectors: ChatDomSelectors }>;

export type ChatCdpProvider = keyof typeof CHAT_CDP_PROVIDERS;

type Action = "click" | "enter";
export type ChatVisibility = "visible" | "hidden";
export type ChatPredicates = {
	visibility_state?: ChatVisibility;
	composer_present?: boolean;
	composer_empty?: boolean;
	target_ready?: boolean;
	document_matches?: boolean;
	user_turn_count_increased?: boolean;
	prompt_matches?: boolean;
	fresh_user_echo?: boolean;
	new_user_count_admissible?: boolean;
	conversation_mode_matches?: boolean;
	confirmation_within_deadline?: boolean;
	cursor_present?: boolean;
	observation_available?: boolean;
};

export function chatReadiness({ visibility, composer }: Pick<ChatSnapshot, "visibility" | "composer">) {
	return {
		visibility_state: visibility,
		composer_present: composer !== null,
		target_ready: visibility === "visible" && composer !== null,
	};
}

type ClaudePasteReadiness = {
	composer_length: number | null;
	composer_empty: boolean;
	scope_present: boolean;
	busy: boolean;
	editor_present: boolean;
	editor_focused: boolean;
	attachment_count: number;
};

export type ClaudePasteGuard = {
	reason: "target_changed" | "editor_missing" | "composer_scope_missing" | "composer_not_empty" |
		"composer_busy" | "existing_attachment" | "paste_already_started" | "user_turns_changed" |
		"editor_focus_unconfirmed" | "tab_activation_failed";
	predicates: ClaudePasteReadiness & {
		document_matches: boolean; route_matches: boolean; user_count_matches: boolean; user_keys_match: boolean;
	};
};

export class ClaudePasteGuardError extends Error {
	constructor(readonly guard: ClaudePasteGuard) {
		super("Could not start a guarded Claude paste.");
	}
}

export type ClaudeAttachment = { label: string; preview: string; lineCountText: string | null };
type ClaudeChip = { name: string; pending: boolean; paste?: ClaudeAttachment; pastedLines?: number };

function claudePasteLines(prompt: string): string[] {
	return prompt.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
}

export function matchesClaudeAttachment(chips: ClaudeChip[] | undefined, expected: ClaudeAttachment): boolean {
	return chips?.length === 1 && !chips[0]?.pending &&
		chips[0]?.paste?.label === expected.label && chips[0].paste.preview === expected.preview &&
		chips[0].paste.lineCountText === expected.lineCountText;
}

export function verifyClaudePaste(prompt: string, snapshot: Pick<ChatSnapshot, "composer" | "draftAttachments" | "claudePasteReadiness">): ClaudeAttachment | null {
	const chips = snapshot.draftAttachments;
	const chip = chips?.[0];
	if (!(snapshot.claudePasteReadiness?.composer_empty ?? snapshot.composer === "") ||
		chips?.length !== 1 || !chip?.paste || chip.pending) return null;
	const lines = claudePasteLines(prompt);
	const preview = lines.join(" ").replace(/\s+/g, " ").trim().slice(0, 240);
	const expectedLabel = `Pasted text, ${lines.length} ${lines.length === 1 ? "line" : "lines"}`;
	const { label, preview: observed, lineCountText } = chip.paste;
	const normalizeCount = (text: string) => text.replace(/(\d),(?=\d{3}\b)/g, "$1");
	const badge = `Pasted · ${lines.length} ${lines.length === 1 ? "line" : "lines"}`;
	return observed === preview && (normalizeCount(label) === expectedLabel || label === "Pasted text") &&
		(!lineCountText || normalizeCount(lineCountText) === badge) ? chip.paste : null;
}

function pasteHash(attachment: ClaudeAttachment): string {
	return createHash("sha256").update(JSON.stringify([attachment.label, attachment.preview])).digest("hex");
}

function matchesPastedTurn(turn: Turn, expectedHash: string): boolean {
	const chip = turn.attachments?.[0];
	return turn.attachments?.length === 1 && Boolean(chip?.paste && !chip.pending && pasteHash(chip.paste) === expectedHash);
}

function matchesPastedLineCount(turn: Turn, expected: number): boolean {
	const chip = turn.attachments?.[0];
	return turn.attachments?.length === 1 && Boolean(chip && !chip.pending && chip.pastedLines === expected);
}

type Turn = {
	key: string; position: number; text: string; complete: boolean;
	transcriptTurnKey?: string | null;
	chatgptTranscript?: "full" | "collapsed";
	attachments?: ClaudeChip[];
	code?: string[];
	links?: [string, string][];
};
type ComposerTextDiagnostic = {
	text_branch: "no_composer" | "textarea" | "paragraphs" | "fallback";
	paragraph_count: number;
	child_tags: string[];
};
type ComposerDiagnostic = ComposerTextDiagnostic & {
	editors: number;
	regions: number;
	composer_null: boolean;
};

export type ChatSnapshot = {
	document: string;
	conversationPath?: string;
	visibility: ChatVisibility;
	dots: boolean;
	composer: string | null;
	composerDiagnostic?: ComposerDiagnostic;
	viewportCollapsed?: boolean;
	action: Action | null;
	users: Turn[];
	assistants: Turn[];
	busy: boolean;
	claude?: true;
	claudeUrl?: string;
	draftAttachments?: ClaudeChip[];
	claudePasteReadiness?: ClaudePasteReadiness;
	superhuman?: {
		approvalMode: string | null;
		unknownControl?: string;
		taskId: string | null;
		userCount: number;
		latestUser: Turn | null;
	};
};

export const CHAT_EFFORTS = ["current", "light", "standard", "heavy", "max"] as const;
export type ChatEffort = typeof CHAT_EFFORTS[number];
const EFFORT_INDEX = { light: 1, standard: 2, heavy: 3, max: 4 } as const;
export const CLAUDE_MODELS = {
	"fable-5.2": "Fable 5.2",
	"opus-5.5": "Opus 5.5",
	"sonnet-5.5": "Sonnet 5.5",
	"haiku-5.5": "Haiku 5.5",
} as const;
export type EffortFailure = "effort_unavailable" | "effort_unconfirmed" | "effort_limited";
type ModelFailure = "model_unavailable" | "model_unconfirmed";
export type ModelStep = "button" | "menu_open" | "more" | "item";
export type EffortPredicate =
	| "button_missing" | "button_disabled_or_ambiguous" | "menu_not_expanded" | "slider_missing"
	| "slider_range" | "slider_value" | "ordinal_missing" | "ordinal_mismatch" | "label_mismatch"
	| "selection_changed" | "route_changed" | "locked" | "usage_limited"
	| "unsupported_level" | "slider_geometry_unconfirmed" | "menu_close_unconfirmed" | "evaluation_failed";
export type EffortResult = { reason?: EffortFailure; previous?: number; predicate?: EffortPredicate };
export type EffortMode = "set" | "verify" | "restore" | "rollback";
export type EffortProbe = {
	mode: EffortMode;
	sessionFound: boolean;
	buttonVisible: boolean;
	buttonEnabled: boolean;
	expanded: boolean;
	sliderFound: boolean;
	value: number | null;
	positionMatched: boolean;
	locked: boolean;
	branch: string;
};

export interface ChatPage {
	model?(target: string, document: string, mode: EffortMode):
		Promise<{ reason?: ModelFailure; previous?: string; step?: ModelStep }>;
	effort?(target: number, document: string, mode: EffortMode,
		probe?: (detail: EffortProbe) => void): Promise<EffortResult>;
	observe(signal?: AbortSignal): Promise<ChatSnapshot>;
	observeConfirmation?(signal?: AbortSignal): Promise<ChatSnapshot>;
	type(text: string, document: string, onInsert: () => void): Promise<void | "viewport_collapsed">;
	clearPrompt?(prompt: string, document: string): Promise<boolean>;
	pasteClaude?(prompt: string, baseline: ChatSnapshot): Promise<ChatSnapshot>;
	clearClaudePaste?(): Promise<boolean>;
	dispatch(action: Action, prompt: string, baseline: ChatSnapshot, attachment?: ClaudeAttachment): Promise<void | false>;
	forceFrame?(signal: AbortSignal): Promise<void>;
	screenshot(): Promise<string>;
}

type ChatConfirmationTrace = {
	baselineUserCount: number;
	userCount: number;
	promptMatches: boolean;
	composerEmpty: boolean;
	documentMatches: boolean;
	taskMatches: boolean;
	userKeyPresent: boolean;
};

export type ChatTraceDetail = ChatConfirmationTrace | EffortProbe | { count: number };

type Timing = {
	now: () => number;
	pause: (maxMs?: number) => Promise<void>;
	timeoutMs?: number;
	stableMs?: number;
	onTyped?: () => void;
	onEffortSet?: () => void;
	model?: string;
	modelRestore?: boolean;
	effort?: ChatEffort;
	effortRestore?: boolean;
	trace?: (stage: string, visibility?: ChatVisibility, detail?: ChatTraceDetail) => void;
};
const defaultTiming: Timing = {
	now: () => performance.now(),
	pause: (maxMs = 250) => new Promise((resolve) => setTimeout(resolve, Math.min(250, maxMs))),
};
export class ChatCdpTargetChanged extends Error {}
export class ChatCdpInsertionTimeout extends Error {}

type FailureReason =
	| "viewport_collapsed"
	| "composer_unavailable"
	| "composer_not_empty"
	| "composer_mismatch"
	| "target_changed"
	| "page_unavailable"
	| "turn_changed";
type Failure = { state: "failed"; reason: FailureReason; screenshotPath: string | null };
type SuperhumanSendBaseline = {
	provider: "superhuman";
	document: string;
	taskId: string | null;
	userText: string;
	baselineUserCount: number;
	baselineLastAssistantKey: string | null;
};
type Uncertain = { state: "uncertain"; reason: "send_unconfirmed"; screenshotPath: string | null; predicates: ChatPredicates } &
	Partial<SuperhumanSendBaseline>;
type ApprovalFailure = {
	state: "failed";
	reason: "approval_requested" | "approval_mode_changed";
	screenshotPath: null;
	control_label?: string;
};
type WaitResult = (DoneChat | Failure | ApprovalFailure | WaitTimeout) & { approval_mode?: string | null };
type WaitTimeout = { state: "uncertain"; reason: "wait_timeout"; screenshotPath: null };
type ComposerMismatch = {
	expected_length: number;
	observed_length: number;
	offset: number;
	expected_code_point: number | "eof";
	observed_code_point: number | "eof";
};
type SendFailure = (Uncertain | (Omit<Failure, "reason"> & {
	reason: FailureReason | "insertion_timeout" | "send_not_ready" | "attachment_unconfirmed" | EffortFailure | ModelFailure;
})) & { composer_left_text: boolean; cleared: boolean; visibility: ChatVisibility | null; composer_mismatch?: ComposerMismatch; effort_predicate?: EffortPredicate; paste_guard?: ClaudePasteGuard };
const SEND_READINESS_MS = 30_000;
const GO_CONFIRMATION_MS = 30_000;
const GO_POLL_MS = 250;
const HIDDEN_FRAME_INTERVAL_MS = 1000;
const WAIT_TIMEOUT_MS = 120_000;
const TURN_STABLE_MS = 5_000;
const HIDDEN_GO_TURNS_STABLE_MS = 3_000;
const READ_TURNS_TIMEOUT_MS = 30_000;

export type SentChat = {
	state: "sent";
	conversationPath?: string;
	visibility: ChatVisibility;
	document: string;
	userKey: string;
	action: Action;
	baselineAssistantKeys: string[];
	predicates?: ChatPredicates;
	userText: string;
	attachmentName?: string;
	attachmentPasteHash?: string;
	attachmentPasteLines?: number;
};
type WaitReceipt = Omit<SentChat, "visibility"> | (
	{ state: "uncertain"; reason: "send_unconfirmed" } & SuperhumanSendBaseline
);
export type DoneChat = { state: "done"; userKey: string; assistantKey: string; text: string; links?: [string, string][] };

type TurnRole = "user" | "assistant";
type TurnNode = {
	node: Element;
	role: TurnRole;
	dots: boolean;
	chatgpt?: { key: string; state: string | null };
};

export function findChatTurns(
	document: Document,
	root: ParentNode | null,
	visible: (node: Element) => boolean,
	selectors: ChatDomSelectors,
	dots: boolean,
): TurnNode[] {
	if (!root) return [];
	if (dots) {
		const messages = Array.from(root.querySelectorAll(selectors.dots.message)).filter(visible);
		if (messages.length) {
			return messages.flatMap<TurnNode>((node) => {
				const senderId = node
					.getAttribute("aria-describedby")
					?.split(/\s+/)
					.find((id) => id.endsWith("-sender"));
				const sender = senderId ? document.getElementById(senderId) : null;
				const label = (sender?.getAttribute("aria-label") ?? sender?.textContent ?? "")
					.trim()
					.toLowerCase();
				if (/^(?:you|user|your message|you said)[:.]?$/.test(label)) {
					return [{ node, role: "user", dots: true }];
				}
				if (/^(?:derpy|assistant|chatgpt|derpy said|chatgpt said)[:.]?$/.test(label)) {
					return [{ node, role: "assistant", dots: true }];
				}
				return [];
			});
		}
	}
	if (selectors.chatgptTranscript && !dots) {
		const rows = Array.from(root.querySelectorAll(
			'[data-turn-key] [data-turn-transcript="live"] :is([data-transcript-key^="user-message-"], [data-transcript-key^="assistant-message-"])',
		)).filter(visible);
		const turns = rows.flatMap<TurnNode>((node) => {
			const group = node.closest("[data-turn-key]");
			const key = group?.getAttribute("data-turn-key");
			if (!key) return [];
			const role = node.matches('[data-transcript-key^="user-message-"]') ? "user" : "assistant";
			const state = node.closest("[data-talvt-turn-state]")?.getAttribute("data-talvt-turn-state") ?? null;
			return [{ node, role, dots: false, chatgpt: { key: `${key}:${role}`, state } }];
		});
		if (turns.length) return turns;
	}
	return Array.from(root.querySelectorAll(`${selectors.user}, ${selectors.assistant}`))
		.filter(visible)
		.map((node) => ({
			node,
			role: node.matches(selectors.user) ? "user" : "assistant",
			dots: false,
		}));
}

/** This function is also serialized into the owning page. Keep its dependencies explicit. */
export function chatDom(
	document: Document,
	visible: (node: Element) => boolean,
	selectors: ChatDomSelectors,
	dots: boolean,
	findTurns = findChatTurns,
	guarded = false,
	layoutEligible?: (node: Element) => boolean,
) {
	const enabled = (node: Element) =>
		!node.hasAttribute("disabled") &&
		node.getAttribute("aria-disabled") !== "true" &&
		node.getAttribute("data-disabled") !== "true";
	const choose = (root: ParentNode, choices: readonly string[], accept = visible) => {
		for (const choice of choices) {
			const nodes = Array.from(root.querySelectorAll(choice)).filter(accept);
			if (nodes.length) return nodes;
		}
		return [];
	};
	const superhuman = selectors.superhuman;
	const editorCandidates = superhuman
		? Array.from(document.querySelectorAll(selectors.composer.join(", ")))
		: choose(document, selectors.composer);
	const editors = editorCandidates.filter(
		(node) => (!superhuman || visible(node)) && !node.closest('dialog, [role="dialog"]') && enabled(node),
	);
	// Check geometry separately because the normal visibility filter excludes zero-size editors.
	const layoutCandidates = layoutEligible && editors.length === 0
		? choose(document, selectors.composer, node =>
			layoutEligible(node) && !node.closest('dialog, [role="dialog"]') && enabled(node))
		: [];
	const editorRect = layoutCandidates.length === 1 ? layoutCandidates[0]?.getBoundingClientRect() : undefined;
	const zeroEditorRect = editorRect?.width === 0 || editorRect?.height === 0;
	const regions = Array.from(document.querySelectorAll(selectors.region)).filter(visible);
	const region = regions.length === 1 ? regions[0] : regions.length === 0 && !superhuman ? document : null;
	const composer = (region || (superhuman && regions.length === 0)) && editors.length === 1
		? (editors[0] as HTMLElement)
		: null;
	const transcript = selectors.transcript;
	const goInput = '[data-testid="go-one-chat-input"]';
	const goScope = superhuman ? composer?.closest(goInput) : null;
	const form = composer && (superhuman
		? goScope
		: transcript ? document : composer.closest("form, [data-chatgpt-composer], [data-testid*='composer']"));
	// Derpy can render its Send button outside the composer container.
	const dotsButtons = dots && composer && !superhuman
		? Array.from(document.querySelectorAll('button[aria-label="Send"]'))
		: [];
	const buttons = dotsButtons.length
		? dotsButtons.filter((node) => visible(node) && !node.closest('dialog, [role="dialog"]'))
		: form ? choose(form, selectors.send).filter((node) => !superhuman || node.closest(goInput) === goScope) : [];
	const claudeComposerScope = (() => {
		if (!transcript || !composer) return null;
		// An empty Claude composer can hide and disable Send before paste.
		const anchors = document.querySelectorAll(selectors.send.join(", "));
		if (anchors.length !== 1) return null;
		const anchor = anchors[0]!;
		const form = composer.closest("form");
		if (form?.contains(anchor)) return form;
		for (let scope = composer.parentElement; scope && scope !== document.body; scope = scope.parentElement) {
			if (scope.contains(anchor)) return scope;
		}
		return null;
	})();
	const attachmentSelector = '[data-testid="attachment-chip"], [data-testid="file-thumbnail"], [data-testid="file-card"], [data-cds="MessageAttachmentsQuote"]';
	const quoteSelector = '[data-testid="file-thumbnail"][data-cds="MessageAttachmentsQuote"][data-cds-attachment][data-variant="compact"]';
	const attachmentNodes = (root: ParentNode | null, draft = false) =>
		Array.from(root?.querySelectorAll(attachmentSelector) ?? []).filter(node =>
			visible(node) && !node.parentElement?.closest(attachmentSelector) &&
			(!draft || !node.closest(`${selectors.region}, ${selectors.turn}, dialog, [role="dialog"]`)));
	const readAttachment = (node: Element, draft = false): ClaudeChip => {
		const filename = node.querySelector('[data-testid="attachment-name"], [data-testid="file-name"]');
		const labels = node.querySelectorAll('[data-cds="CardLink"][role="button"]');
		const previews = node.querySelectorAll("blockquote");
		const validRow = !draft || Boolean(node.closest('[data-cds="MessageAttachments"][data-cds-composer-attachments-row]'));
		const paste = node.matches(quoteSelector) && validRow && labels.length === 1 && previews.length === 1
			? {
				label: labels[0]!.textContent?.trim() ?? "",
				preview: previews[0]!.textContent ?? "",
				lineCountText: node.querySelector('[data-cds="Badge"] bdi')?.textContent?.trim() ?? null,
			}
			: undefined;
		// A transcript thumbnail may expose just its badge, with no preview or text echo.
		const lineLabel = !draft && node.matches('[data-testid="file-thumbnail"]')
			? (node.querySelector('[data-cds="Badge"] bdi')?.textContent ??
				node.getAttribute("aria-label") ?? node.textContent)?.trim()
			: undefined;
		const lineMatch = lineLabel?.match(/^Pasted · ([1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+) (line|lines)$/);
		const pastedLines = lineMatch ? Number(lineMatch[1]!.replaceAll(",", "")) : undefined;
		return {
			name: (node.getAttribute("data-filename") ?? filename?.textContent ?? node.getAttribute("title") ?? "").trim(),
			pending: node.matches('[aria-busy="true"], [data-state="pending"], [data-state="uploading"], [data-state="error"], [data-state="failed"]') ||
				Boolean(node.querySelector('[aria-busy="true"], [role="progressbar"]')),
			...(paste && { paste }),
			...(pastedLines !== undefined && Number.isSafeInteger(pastedLines) &&
				lineMatch?.[2] === (pastedLines === 1 ? "line" : "lines") && { pastedLines }),
		};
	};
	const claudeAttachmentNodes = attachmentNodes(claudeComposerScope, true);
	const send = buttons.length === 1 && enabled(buttons[0]) ? (buttons[0] as HTMLButtonElement) : null;
	const hasSend = dotsButtons.length > 0 || Boolean(form?.querySelector(selectors.send.join(", ")));
	const action: Action | null = composer && (send ? "click" : hasSend || transcript || superhuman ? null : "enter");
	const visibility: ChatVisibility = document.visibilityState === "hidden" ? "hidden" : "visible";
	const thread = superhuman ? region?.querySelector(superhuman.thread) ?? null : region;
	const observed = findTurns(document, thread, visible, selectors, dots);
	const taskId = superhuman ? document.URL?.match(/^https:\/\/go\.superhuman\.com\/tasks\/([0-9a-f-]+)\/?(?:[?#]|$)/i)?.[1] : undefined;
	const threadRows = superhuman
		? Array.from(thread?.querySelectorAll(`${selectors.user}, ${selectors.assistant}`) ?? [])
		: [];
	const rowNodes = superhuman ? threadRows : observed.map(({ node }) => node);
	const order = new Map(rowNodes.map((node, index) => [node, index]));
	const stopVisible = Array.from((superhuman ? thread : document)?.querySelectorAll(selectors.stop) ?? []).some(visible);
	const busy =
		stopVisible ||
		observed.some(({ chatgpt }) => chatgpt?.state === "in_progress") ||
		(transcript && observed.some(({ node, role }) =>
			role === "assistant" &&
			node.querySelector(transcript.assistantMessage)?.getAttribute(transcript.streaming) === "true"
		)) ||
		(dots &&
			observed.some(
				({ node }) =>
					node.matches(selectors.dots.busy) ||
					Array.from(node.querySelectorAll(selectors.dots.busy)).some(visible),
			));
	const composerDiagnostic: ComposerDiagnostic = {
		editors: editors.length, regions: regions.length, composer_null: composer === null,
		text_branch: "no_composer", paragraph_count: 0, child_tags: [],
	};
	const text = (node: HTMLElement, diagnostic?: ComposerTextDiagnostic) => {
		if (node.tagName === "TEXTAREA") {
			if (diagnostic) diagnostic.text_branch = "textarea";
			return (node as HTMLTextAreaElement).value;
		}
		if (!transcript && !superhuman && !dots && node.matches('.ProseMirror[contenteditable="true"]')) {
			const decoration = '.ProseMirror-widget, [contenteditable="false"]';
			if (node.querySelector(decoration)) {
				// Filter a detached copy so observing the draft never changes the editor.
				node = node.cloneNode(true) as HTMLElement;
				node.querySelectorAll(decoration).forEach((widget) => widget.remove());
			}
		}
		const paragraphs = Array.from(node.children);
		const allParagraphs = paragraphs.length > 0 && paragraphs.every((child) => child.tagName === "P");
		if (diagnostic) {
			diagnostic.text_branch = allParagraphs ? "paragraphs" : "fallback";
			diagnostic.paragraph_count = paragraphs.filter(({ tagName }) => tagName === "P").length;
			const tags = new Set(["P", "DIV", "SPAN", "BR", "BLOCKQUOTE", "PRE", "UL", "OL", "LI", "H1", "H2", "H3", "TABLE", "HR"]);
			diagnostic.child_tags = [...new Set(paragraphs.map(({ tagName }) => tags.has(tagName) ? tagName : "OTHER"))];
		}
		if (allParagraphs) {
			if (!transcript) return paragraphs.map((child) => child.textContent ?? "").join("\n");
			const inlineText = (part: Node): string => {
				if (part.nodeType === 3) return part.nodeValue ?? "";
				if (part.nodeName === "BR") return "\n";
				return Array.from(part.childNodes, inlineText).join("");
			};
			return paragraphs.map((paragraph) => {
				const parts = Array.from(paragraph.childNodes);
				// An empty ProseMirror paragraph can contain a single placeholder break.
				return parts.length === 1 && parts[0]?.nodeName === "BR" ? "" : inlineText(paragraph);
			}).join("\n");
		}
		return node.innerText ?? node.textContent ?? "";
	};
	const composerText = composer ? text(composer, composerDiagnostic) : null;
	const idleSend = buttons.length === 1 && !send && composerText === "";
	// Claude can hide the disabled Send control when the composer is empty.
	const hiddenClaudeSend = buttons.length === 0
		? claudeComposerScope?.querySelector(selectors.send.join(", "))
		: null;
	const claudeIdleSend = idleSend || (
		composerText === "" && hiddenClaudeSend != null && !enabled(hiddenClaudeSend)
	);
	const goEchoText = (node: HTMLElement): string => {
		const hiddenLabel = ".origin-sr-only";
		if (!node.querySelector(hiddenLabel)) return node.innerText ?? node.textContent ?? "";

		// Read around the label without mutating the transcript. Keep block and
		// hard breaks so a trailing quote marker remains on its own line.
		const read = (part: Node): string => {
			if (part.nodeType === 3) return part.nodeValue ?? "";
			if (part.nodeType !== 1) return "";
			const element = part as HTMLElement;
			if (element.matches(hiddenLabel)) return "";
			if (element.tagName === "BR") return "\n";
			const content = Array.from(element.childNodes, read).join("");
			return element.matches("div, p, blockquote, pre, li") ? `\n${content}\n` : content;
		};
		return read(node);
	};
	const goUser = (node: Element): Turn | null => {
		const position = order.get(node);
		if (!taskId || position === undefined) return null;
		const element = node as HTMLElement;
		return {
			key: `${taskId}:${position}`,
			position,
			text: goEchoText(element),
			complete: false,
		};
	};
	const turns = (role: TurnRole, userKeys = new Set<string>()): Turn[] => {
		const matching = observed.filter((entry) => entry.role === role);
		const unique = new Map<string, Turn>();
		for (const { node, dots: senderLabelled, chatgpt } of matching) {
			if (chatgpt) {
				if (unique.has(chatgpt.key)) continue;
				const contentSelector = role === "assistant" ? ".markdown" : "[data-accepted-prompt-id]";
				let content = (node.querySelector(contentSelector) ?? node) as HTMLElement;
				const screenReaderLabel = '[class*="sr-only"]';
				const toggleSelector = 'button, [role="button"], summary';
				const toggleIndex = role === "user"
					? Array.from(content.querySelectorAll(toggleSelector)).findIndex((toggle) =>
						visible(toggle) && (toggle.textContent?.trim() || toggle.getAttribute("aria-label")) === "Show more")
					: -1;
				const collapsed = toggleIndex >= 0;
				if (collapsed || content.querySelector(screenReaderLabel)) {
					// Exclude transcript controls and labels without changing the observed page.
					content = content.cloneNode(true) as HTMLElement;
					if (collapsed) content.querySelectorAll(toggleSelector)[toggleIndex]?.remove();
					content.querySelectorAll(screenReaderLabel).forEach((label) => label.remove());
				}
				unique.set(chatgpt.key, {
					key: chatgpt.key,
					position: order.get(node) ?? -1,
					text: text(content),
					complete: role === "assistant" && (
						chatgpt.state === "complete" || (chatgpt.state === null && !stopVisible)
					),
					...(role === "user" && { chatgptTranscript: collapsed ? "collapsed" : "full" }),
				});
				continue;
			}
			if (matching.some(({ node: candidate }) => candidate !== node && node.contains(candidate)))
				continue;
			if (superhuman) {
				if (role === "user") {
					const turn = goUser(node);
					if (turn) unique.set(turn.key, turn);
					continue;
				}
				const key = node.getAttribute("data-message-id");
				if (!key || unique.has(key)) continue;
				const content = node.cloneNode(true) as HTMLElement;
				for (const decoration of content.querySelectorAll('time, button, [role="button"], input')) {
					decoration.remove();
				}
				unique.set(key, {
					key,
					position: order.get(node) ?? -1,
					text: text(content).trim(),
					complete: idleSend && node.getAttribute("data-message-state") === "final",
				});
				continue;
			}
			if (transcript) {
				const key = node.getAttribute(transcript.idAttribute);
				if (!key || unique.has(key) || userKeys.has(key)) continue;
				const message = role === "assistant" ? node.querySelector(transcript.assistantMessage) : null;
				const content = role === "assistant"
					? message?.querySelector(transcript.assistantText)
					: node.querySelector(transcript.userText);
				unique.set(key, {
					key,
					position: order.get(node) ?? -1,
					text: content ? text(content as HTMLElement) : "",
					complete: claudeIdleSend && message?.getAttribute(transcript.streaming) === "false",
				...(role === "user" && {
						attachments: attachmentNodes(node).map(attachment => readAttachment(attachment)),
					}),
					...(role === "assistant" && {
						transcriptTurnKey: message?.getAttribute(transcript.pairAttribute) ?? null,
					}),
				});
				continue;
			}
			const group = node.closest(selectors.turn);
			const groupKey =
				group?.getAttribute("data-turn-key") ??
				group?.getAttribute("data-message-id") ??
				group?.getAttribute("data-testid") ??
				"";
			let key =
				node.getAttribute("data-response-body") ||
				node.getAttribute("data-dil-message-id") ||
				node.getAttribute("data-message-id") ||
				groupKey;
			if (!key) continue;
			while (userKeys.has(key)) key = `assistant:${key}`;
			if (unique.has(key)) continue;
			const content =
				node.querySelector(
					senderLabelled
						? selectors.dots.fittedText
						: "[data-response-body], [data-dil-response], .markdown",
				) ?? node;
			unique.set(key, {
				key,
				position: order.get(node) ?? -1,
				text: text(content as HTMLElement),
				...(guarded && dots && role === "user" && {
					code: Array.from(content.querySelectorAll("code"), (item) => item.textContent ?? ""),
				}),
				...(guarded && dots && role === "assistant" && {
					links: Array.from(content.querySelectorAll<HTMLAnchorElement>("a[href]"))
						.filter((link) => visible(link) && /^https?:\/\//i.test(link.href))
						.map((link): [string, string] => [text(link).trim().slice(0, 120), link.href]),
				}),
				complete:
					role === "assistant" &&
					Boolean(
						node.closest(selectors.terminal) ||
							group?.querySelector(selectors.terminal) ||
							Array.from(group?.querySelectorAll(selectors.completion) ?? []).some(visible),
					),
			});
		}
		return [...unique.values()];
	};
	const users = turns("user");
	const assistants = turns("assistant", new Set(users.map(({ key }) => key)));
	let approval: ChatSnapshot["superhuman"];
	if (superhuman) {
		const modes = Array.from(document.querySelectorAll(`button[aria-label^="${superhuman.modePrefix}"]`))
			.filter((node) => visible(node) && !thread?.contains(node));
		const mode = modes.find((node) => node.getAttribute("aria-label") !== `${superhuman.modePrefix}Ask for approval`)
			?? modes[0];
		const approvalMode = mode?.getAttribute("aria-label")?.slice(superhuman.modePrefix.length) ?? null;
		// Echo proof uses the mounted thread, independent of each row's layout box.
		const userRows = threadRows.filter((node) => node.matches(selectors.user));
		const lastUser = userRows.at(-1);
		approval = {
			approvalMode,
			taskId: taskId ?? null,
			userCount: userRows.length,
			latestUser: lastUser ? goUser(lastUser) : null,
		};
		const approvalAnchor = userRows.filter((node) => !node.closest('[hidden], [inert], [aria-hidden="true"]')).at(-1);
		if (approvalAnchor && thread) {
			for (const control of thread.querySelectorAll(superhuman.controls)) {
				// DOCUMENT_POSITION_FOLLOWING is 4. Exclude controls inside the prompt itself.
				if (approvalAnchor.contains(control) || !(approvalAnchor.compareDocumentPosition(control) & 4) ||
					!visible(control) || !enabled(control) || control.matches(":disabled")) continue;
				const label = control.getAttribute("aria-label")?.trim() || control.textContent?.trim() || "";
				if (!superhuman.allowedLabels.includes(label)) {
					approval.unknownControl = label;
					break;
				}
			}
		}
	}
	return {
		composer,
		zeroEditorRect,
		composerDiagnostic,
		claudeComposerScope,
		claudeAttachmentNodes,
		send,
		action,
		snapshot: {
			dots, visibility, composer: composerText, action, users, assistants, busy,
			...(transcript && {
				claude: true as const,
				draftAttachments: claudeAttachmentNodes.map(node => readAttachment(node, true)),
				claudePasteReadiness: {
					composer_length: composer?.innerText?.length ?? composerText?.length ?? null,
					// A blank Claude editor can render only line breaks outside paragraph nodes.
					composer_empty: composerText !== null && /^[\r\n]*$/.test(composerText),
					scope_present: claudeComposerScope !== null,
					busy,
					editor_present: composer !== null,
					editor_focused: composer !== null && document.activeElement === composer,
					attachment_count: claudeAttachmentNodes.length,
				},
			}),
			...(approval && { superhuman: approval }),
		},
	};
}

export function snapshotChat(
	document: Document,
	visible: (node: Element) => boolean,
	identity: string,
	dots = false,
	provider: ChatCdpProvider = "chatgpt",
): ChatSnapshot {
	return { ...chatDom(document, visible, CHAT_CDP_PROVIDERS[provider].selectors, dots).snapshot, document: identity };
}

async function writeComposerDiagnostic(before: ChatSnapshot, observed: ChatSnapshot, mismatch: ComposerMismatch) {
	const diagnostic = observed.composerDiagnostic;
	if (!diagnostic) return;
	const directory = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "chat-cdp", "diag");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const permissions = await lstat(directory);
	if (!permissions.isDirectory() || (permissions.mode & 0o777) !== 0o700) return;
	const hash = (identity: string) => createHash("sha256").update(identity).digest("hex");
	const data = JSON.stringify({
		editors: diagnostic.editors,
		regions: diagnostic.regions,
		composer_null: diagnostic.composer_null,
		text_branch: diagnostic.text_branch,
		paragraph_count: diagnostic.paragraph_count,
		child_tags: diagnostic.child_tags,
		expected_length: mismatch.expected_length,
		observed_length: mismatch.observed_length,
		baseline_document_sha256: hash(before.document),
		observed_document_sha256: hash(observed.document),
	});
	const timestamp = Date.now();
	for (let offset = 0; offset <= 20; offset++) {
		const filename = `${new Date(timestamp + offset).toISOString()}-composer_mismatch.json`;
		try {
			await writeFile(join(directory, filename), data, { mode: 0o600, flag: "wx" });
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	const files = (await readdir(directory, { withFileTypes: true }))
		.filter(file => file.isFile() && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z-composer_mismatch\.json$/.test(file.name))
		.map(file => file.name).sort().reverse();
	await Promise.allSettled(files.slice(20).map(file => unlink(join(directory, file))));
}

async function evidence(page: ChatPage): Promise<string | null> {
	try {
		return await page.screenshot();
	} catch {
		return null;
	}
}

async function failure(page: ChatPage, reason: FailureReason): Promise<Failure> {
	return { state: "failed", reason, screenshotPath: await evidence(page) };
}

function hiddenFramePoll(page: Pick<ChatPage, "forceFrame">, timing: Timing, deadline: number) {
	let nextFrameAt = timing.now() + HIDDEN_FRAME_INTERVAL_MS;
	let count = 0;
	return async (visibility: ChatVisibility) => {
		if (visibility !== "hidden" || !page.forceFrame) return;
		const now = timing.now();
		if (now < nextFrameAt || now >= deadline) return;
		nextFrameAt = now + HIDDEN_FRAME_INTERVAL_MS;
		const signal = AbortSignal.timeout(Math.ceil(Math.min(HIDDEN_FRAME_INTERVAL_MS, deadline - now)));
		try {
			await page.forceFrame(signal);
		} catch {
			return;
		}
		timing.trace?.("frame_forced", undefined, { count: ++count });
	};
}

function normalizePrompt(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function normalizeSuperhumanEcho(text: string): string {
	const blankQuoteLine = /^[ \t]*>(?:[ \t]*>)*[ \t]*$/;
	const lines = text.trimEnd().split(/\r?\n/);
	while (lines.length && (!lines.at(-1)!.trim() || blankQuoteLine.test(lines.at(-1)!))) {
		lines.pop();
	}
	return normalizePrompt(lines.join("\n"));
}

function matchesGuardedChatgptPrefix(snapshot: ChatSnapshot, turn: Turn, expected: string): boolean {
	if (!turn.chatgptTranscript || snapshot.dots || snapshot.claude || snapshot.superhuman ||
		snapshot.composer !== "") return false;
	const echo = normalizePrompt(turn.text);
	const prompt = normalizePrompt(expected);
	return echo.length >= 2_000 && echo.length < prompt.length && prompt.startsWith(echo);
}

function matchesEcho(snapshot: ChatSnapshot, turn: Turn, expected: string): boolean {
	const received = turn.text;
	if (turn.code && snapshot.dots) {
		const fenced = /^([^\n]+\[dots-cli [0-9a-f]{32}\]\n\n)(`{3,})\n([\s\S]*)\n\2$/.exec(expected);
		if (fenced) {
			return received.startsWith(fenced[1].trimEnd()) && turn.code.length === 1 &&
				(turn.code[0] === fenced[3] || turn.code[0] === fenced[3] + "\n");
		}
	}
	if (snapshot.superhuman) return normalizeSuperhumanEcho(received) === normalizeSuperhumanEcho(expected);
	if (turn.chatgptTranscript) {
		if (turn.chatgptTranscript === "full") return normalizePrompt(received) === normalizePrompt(expected);
		// A collapsed bubble can omit the line break before the bridge's quoted body.
		const echo = received.replace(/\s+/g, "");
		const prompt = expected.replace(/\s+/g, "");
		const header = /^\[from[^·\]]+·[\w.-]+·\d+\]>/.exec(prompt)?.[0];
		return Boolean(header && echo.startsWith(header) && prompt.startsWith(echo) &&
			echo.length >= Math.min(prompt.length, 2_000));
	}
	if (received === expected) return true;
	if (!snapshot.claude && !snapshot.dots) return false;
	// Claude can omit the prompt file's final line ending from the echoed turn.
	if (snapshot.claude && received === expected.replace(/\r?\n$/, "")) return true;
	// The rendered turn omits the Markdown markers from blockquotes.
	const quotePrefix = snapshot.claude ? /^ {0,3}(?:[|>][ \t]+)+/gm : /^ {0,3}>[ \t]+/gm;
	const rendered = expected.replace(quotePrefix, "");
	return rendered !== expected && normalizePrompt(received) === normalizePrompt(rendered);
}

export async function sendChat(
	page: ChatPage,
	prompt: string,
	timing = defaultTiming,
): Promise<(SentChat | SendFailure) & { effort_restored?: boolean; model_restored?: boolean; model_step?: ModelStep }> {
	const level = timing.effort ?? "current";
	const target = level === "current" ? undefined : EFFORT_INDEX[level];
	const model = timing.model;
	if (!model && target === undefined) return sendChatOnce(page, prompt, timing);
	const probe = (detail: EffortProbe) => timing.trace?.("effort_probe", undefined, detail);
	let modelStep: ModelStep | undefined;
	let effortPredicate: EffortPredicate | undefined;
	const proveEffort = async (index: number, document: string, mode: "set" | "verify"): Promise<EffortResult> => {
		const proof = await page.effort?.(index, document, mode, probe).catch(() => ({
			reason: "effort_unconfirmed", predicate: "evaluation_failed",
		} as const)) ?? { reason: "effort_unavailable", predicate: "slider_missing" };
		if (proof.reason) effortPredicate = proof.predicate ?? "evaluation_failed";
		return proof;
	};
	let restoreEffort: ((mode: EffortMode) => Promise<EffortResult>) | undefined;
	let restoreModel: ((mode: EffortMode) => Promise<{ reason?: ModelFailure }>) | undefined;
	const result = await sendChatOnce(page, prompt, timing, {
		set: async (document) => {
			if (model) {
				const outcome = await page.model?.(model, document, "set").catch(() => ({ reason: "model_unconfirmed" } as const));
				if (!outcome) {
					modelStep = "button";
					return "model_unavailable";
				}
				if ("step" in outcome) modelStep = outcome.step;
				if ("previous" in outcome && outcome.previous && timing.modelRestore) {
					const previous = outcome.previous;
					restoreModel = (mode) => page.model!(previous, document, mode);
				}
				if (outcome.reason) return outcome.reason;
				timing.trace?.("model_set");
			}
			if (target === undefined) return;
			const outcome = await proveEffort(target, document, "set");
			const previous = outcome.previous;
			if (previous !== undefined && previous !== EFFORT_INDEX.max && timing.effortRestore !== false) {
				restoreEffort = (mode) => page.effort!(previous, document, mode, probe);
			}
			if (outcome.reason) return outcome.reason;
			if (model) {
				const verified = await page.model!(model, document, "verify")
					.catch(() => ({ reason: "model_unconfirmed" } as const));
				if (verified.reason) return verified.reason;
			}
			timing.onEffortSet?.();
			timing.trace?.("effort_set");
		},
		verify: async (document) => {
			if (target !== undefined) {
				const reason = (await proveEffort(target, document, "verify")).reason;
				if (reason) return reason;
			}
			if (model) {
				return (await page.model!(model, document, "verify")
					.catch(() => ({ reason: "model_unconfirmed" } as const))).reason;
			}
		},
	});
	const mode = result.state === "sent" ? "restore" : "rollback";
	const restored = await restoreEffort?.(mode).then(({ reason }) => !reason, () => false);
	if (restored !== undefined) timing.trace?.(restored ? "effort_restored" : "effort_restore_unconfirmed");
	const modelRestored = await restoreModel?.(mode).then(({ reason }) => !reason, () => false);
	return {
		...result,
		...(effortPredicate && { effort_predicate: effortPredicate }),
		...(result.state === "failed" && result.reason === "model_unavailable" && modelStep
			? { model_step: modelStep } : {}),
		...(restored === undefined ? {} : { effort_restored: restored }),
		...(modelRestored === undefined ? {} : { model_restored: modelRestored }),
	};
}

async function sendChatOnce(
	page: ChatPage,
	originalPrompt: string,
	timing: Timing,
	selection?: {
		set(document: string): Promise<EffortFailure | ModelFailure | undefined>;
		verify(document: string): Promise<EffortFailure | ModelFailure | undefined>;
	},
): Promise<SentChat | SendFailure> {
	let prompt = originalPrompt;
	let attachment: ClaudeAttachment | undefined;
	let attachmentPasteHash: string | undefined;
	let attachmentPasteLines: number | undefined;
	let pasteGuard: ClaudePasteGuard | undefined;
	let needsAttachment = false;
	let dispatchedVisibility: ChatVisibility | undefined;
	let composerMismatch: ComposerMismatch | undefined;
	let typedIn: string | undefined;
	let pastedIn: string | undefined;
	let lastSnapshot: ChatSnapshot | undefined;
	let goBaseline: SuperhumanSendBaseline | undefined;
	let predicates: ChatPredicates = { observation_available: false };
	const observe = async (signal?: AbortSignal, confirmation = false) => {
		lastSnapshot = await (confirmation && page.observeConfirmation
			? page.observeConfirmation(signal)
			: page.observe(signal));
		return lastSnapshot;
	};
	const finish = async (reason: SendFailure["reason"]): Promise<SendFailure> => {
		let cleared = false;
		if (!dispatchedVisibility && typedIn !== undefined && page.clearPrompt) {
			timing.trace?.("cleanup_started");
			cleared = await page.clearPrompt(prompt, typedIn).catch(() => false);
			if (cleared && lastSnapshot?.document === typedIn) {
				lastSnapshot = { ...lastSnapshot, composer: "" };
			}
			timing.trace?.(cleared ? "composer_cleared" : "composer_preserved");
		}
		if (!dispatchedVisibility && pastedIn !== undefined) {
			if (typedIn === undefined && page.clearPrompt) {
				cleared = await page.clearPrompt(originalPrompt, pastedIn).catch(() => false);
			}
			const cardCleared = await page.clearClaudePaste?.().catch(() => false);
			const after = await observe().catch(() => null);
			cleared = (cleared || (after?.claudePasteReadiness?.composer_empty ?? after?.composer === "")) && cardCleared === true;
		}
		// Preserve the last Go sample once dispatch starts. A second read or
		// screenshot could extend the confirmation deadline on a stalled tab.
		if (!goBaseline && reason !== "viewport_collapsed") await observe().catch(() => undefined);
		const draftUncleared = !dispatchedVisibility && typedIn !== undefined && !cleared &&
			(reason === "composer_mismatch" || reason === "send_not_ready" || reason.startsWith("effort_"));
		const receipt = {
			visibility: dispatchedVisibility ?? lastSnapshot?.visibility ?? null,
			composer_left_text: draftUncleared ||
				(Boolean(lastSnapshot?.composer) && !(pastedIn && lastSnapshot?.claudePasteReadiness?.composer_empty)),
			cleared,
			screenshotPath: goBaseline || needsAttachment || reason === "viewport_collapsed" ? null : await evidence(page),
		};
		if (reason === "send_unconfirmed") {
			timing.trace?.("uncertain", receipt.visibility ?? undefined);
			return { state: "uncertain", reason, ...receipt, ...goBaseline, predicates };
		}
		timing.trace?.(reason);
		timing.trace?.("failed", receipt.visibility ?? undefined);
		return {
			state: "failed", reason, ...receipt,
			...(composerMismatch && { composer_mismatch: composerMismatch }),
			...(pasteGuard && { paste_guard: pasteGuard }),
		};
	};
	try {
		timing.trace?.("observing");
		const before = await observe();
		if (before.viewportCollapsed) return finish("viewport_collapsed");
		needsAttachment = before.claude === true && prompt.length > 12_000;
		const composerEmpty = before.composer === "" || (needsAttachment && before.claudePasteReadiness?.composer_empty);
		if (before.composer === null || before.busy || !composerEmpty) {
			if (needsAttachment && before.claudePasteReadiness) {
				pasteGuard = {
					reason: before.composer === null ? "editor_missing" : before.busy ? "composer_busy" : "composer_not_empty",
					predicates: {
						...before.claudePasteReadiness, document_matches: true, route_matches: true,
						user_count_matches: true, user_keys_match: true,
					},
				};
			}
			return finish(before.composer === null || before.busy ? "composer_unavailable" :
				needsAttachment ? "attachment_unconfirmed" : "composer_not_empty");
		}
		if (selection) {
			const reason = await selection.set(before.document).catch(() => "effort_unconfirmed" as const);
			if (reason) return finish(reason);
		}
		if (needsAttachment) {
			if (!page.pasteClaude) return finish("attachment_unconfirmed");
			pastedIn = before.document;
			try {
				const pasted = await page.pasteClaude(originalPrompt, before);
				attachment = verifyClaudePaste(originalPrompt, pasted) ?? undefined;
				if (!attachment) return finish("attachment_unconfirmed");
				attachmentPasteHash = pasteHash(attachment);
				attachmentPasteLines = claudePasteLines(originalPrompt).length;
			} catch (error) {
				if (error instanceof ClaudePasteGuardError) pasteGuard = error.guard;
				return finish(error instanceof ChatCdpTargetChanged || pasteGuard?.reason === "target_changed"
					? "target_changed" : "attachment_unconfirmed");
			}
			prompt = "Grade the attached document exactly as instructed in it.";
		}
		timing.trace?.("typing");
		const insertion = await page.type(prompt, before.document, () => {
			typedIn = before.document;
		});
		if (insertion === "viewport_collapsed") return finish(insertion);
		typedIn = before.document;
		timing.onTyped?.();
		timing.trace?.("typed");
		timing.trace?.("waiting_for_send");
		const priorUsers = before.users.map(({ key }) => key);
		const readinessDeadline = timing.now() + SEND_READINESS_MS;
		let ready: ChatSnapshot | undefined;
		let needsButton = before.action !== "enter";
		while (timing.now() < readinessDeadline) {
			// An in-flight read must not extend the readiness window.
			const remaining = readinessDeadline - timing.now();
			let timer: ReturnType<typeof setTimeout> | undefined;
			const typed = await Promise.race([
				page.observe(),
				new Promise<null>((resolve) => {
					timer = setTimeout(() => resolve(null), remaining);
				}),
			]).finally(() => clearTimeout(timer));
			if (!typed || timing.now() >= readinessDeadline) break;
			lastSnapshot = typed;
			if (typed.document !== before.document || typed.dots !== before.dots ||
				(attachment && typed.claudeUrl !== before.claudeUrl))
				return finish("target_changed");
			// On a virtualized list, only the newest visible user turn is relevant.
			const userChanged = before.dots
				? typed.users.at(-1)?.key !== before.users.at(-1)?.key
				: JSON.stringify(typed.users.map(({ key }) => key)) !== JSON.stringify(priorUsers);
			if (userChanged || typed.busy || typed.superhuman?.userCount !== before.superhuman?.userCount) {
				predicates = { ...chatReadiness(typed), user_turn_count_increased: typed.users.length > before.users.length };
				return finish("send_unconfirmed");
			}
			if (typed.composer !== prompt) {
				if (attachment) return finish("attachment_unconfirmed");
				if (!typed.superhuman) {
					const observed = typed.composer ?? "";
					let offset = 0;
					while (offset < Math.min(prompt.length, observed.length) && prompt[offset] === observed[offset]) offset++;
					composerMismatch = {
						expected_length: prompt.length,
						observed_length: observed.length,
						offset,
						expected_code_point: prompt.codePointAt(offset) ?? "eof",
						observed_code_point: observed.codePointAt(offset) ?? "eof",
					};
				}
				const failure = await finish("composer_mismatch");
				if (composerMismatch) await writeComposerDiagnostic(before, typed, composerMismatch).catch(() => undefined);
				return failure;
			}
			if (attachment && !matchesClaudeAttachment(typed.draftAttachments, attachment)) {
				const left = readinessDeadline - timing.now();
				if (left > 0) await timing.pause(left);
				continue;
			}
			// A temporarily unmounted Send button does not authorize Enter.
			if (typed.action !== "enter") needsButton = true;
			if (
				typed.action === "click" ||
				(typed.action === "enter" && !needsButton && typed.visibility === "visible")
			) {
				ready = typed;
				break;
			}
			const left = readinessDeadline - timing.now();
			if (left > 0) await timing.pause(left);
		}
		if (!ready?.action) return finish(attachment && !matchesClaudeAttachment(lastSnapshot?.draftAttachments, attachment)
			? "attachment_unconfirmed" : "send_not_ready");
		if (selection) {
			const reason = await selection.verify(before.document).catch(() => "effort_unconfirmed" as const);
			if (reason) return finish(reason);
		}
		timing.trace?.("send_ready", ready.visibility);
		const defaultDeadline = timing.now() + (timing.timeoutMs ?? 60_000);
		timing.trace?.("dispatch_started");
		dispatchedVisibility = ready.visibility;
		if (ready.superhuman) {
			goBaseline = {
				provider: "superhuman",
				document: ready.document,
				taskId: ready.superhuman.taskId,
				userText: prompt,
				baselineUserCount: ready.superhuman.userCount,
				baselineLastAssistantKey: ready.assistants.at(-1)?.key ?? null,
			};
		}
		try {
			const dispatched = attachment
				? await page.dispatch(ready.action, prompt, ready, attachment)
				: await page.dispatch(ready.action, prompt, ready);
			if (attachment && dispatched === false) {
				dispatchedVisibility = undefined;
				return finish("attachment_unconfirmed");
			}
			timing.trace?.("dispatch_acknowledged");
		} catch (error) {
			if (page.observeConfirmation && error instanceof ChatCdpTargetChanged) {
				dispatchedVisibility = undefined;
				return finish("target_changed");
			}
			// A lost acknowledgement does not prove whether the page handled the action.
			timing.trace?.("dispatch_unacknowledged");
		}
		const deadline = goBaseline
			? timing.now() + Math.min(timing.timeoutMs ?? GO_CONFIRMATION_MS, GO_CONFIRMATION_MS)
			: defaultDeadline;
		timing.trace?.("confirming");
		const forceHiddenFrame = hiddenFramePoll(page, timing, deadline);
		const pauseConfirmation = async (sampleStarted: number) => {
			if (!goBaseline) return timing.pause();
			const remaining = Math.min(deadline, sampleStarted + GO_POLL_MS) - timing.now();
			if (remaining > 0) await timing.pause(remaining);
		};
		while (true) {
			const sampleStarted = timing.now();
			const remaining = deadline - sampleStarted;
			if (remaining < 0 || (goBaseline && remaining === 0)) break;
			// Bound each Go observation on the Node side so a slow read cannot
			// consume the entire window. Every iteration issues a fresh snapshot.
			const signal = goBaseline
				? AbortSignal.timeout(Math.ceil(Math.min(GO_POLL_MS, remaining)))
				: undefined;
			const current = await observe(signal, true).catch(() => null);
			if (!current) {
				if (goBaseline) timing.trace?.("confirmation_read_failed");
				await pauseConfirmation(sampleStarted);
				continue;
			}
			const documentMatches = current.document === before.document;
			// Claude's cleared editor can render blank paragraphs as line breaks.
			const composerEmpty = current.composer === "" ||
				(current.claude === true && current.composer !== null && /^\n+$/.test(current.composer));
			const go = current.superhuman;
			const newest = go ? go.latestUser : current.users.at(-1);
			const newUsers = current.users.filter(({ key }) => !priorUsers.includes(key));
			const promptMatches = Boolean(newest && (attachmentPasteLines !== undefined
				? current.claude && matchesPastedLineCount(newest, attachmentPasteLines)
				: matchesEcho(current, newest, prompt) ||
					(Boolean(page.observeConfirmation && current.conversationPath?.startsWith("/c/")) &&
						newUsers.length === 1 && newUsers[0].key === newest.key &&
						matchesGuardedChatgptPrefix(current, newest, prompt))));
			const newGoUsers = go && goBaseline ? go.userCount - goBaseline.baselineUserCount : undefined;
			const newUserCountAdmissible = newGoUsers !== undefined
				? newGoUsers <= 1 : !goBaseline && (before.dots || newUsers.length <= 1);
			const hasEcho = promptMatches && (newGoUsers !== undefined
				? newGoUsers === 1 : Boolean(newest && !priorUsers.includes(newest.key)));
			const conversationModeMatches = current.dots === before.dots && (!attachment ||
				current.claudeUrl === before.claudeUrl || (/\/new\/?$/.test(before.claudeUrl ?? "") &&
					Boolean(current.claudeUrl && new URL(current.claudeUrl).pathname.startsWith("/chat/"))));
			predicates = {
				...chatReadiness(current),
				composer_empty: composerEmpty,
				document_matches: documentMatches,
				user_turn_count_increased: newGoUsers !== undefined
					? newGoUsers > 0 : current.users.length > before.users.length,
				prompt_matches: promptMatches,
				fresh_user_echo: hasEcho,
				new_user_count_admissible: newUserCountAdmissible,
				conversation_mode_matches: conversationModeMatches,
			};
			if (goBaseline && go) {
				const taskMatches = !goBaseline.taskId || go.taskId === goBaseline.taskId;
				timing.trace?.("confirmation_sample", current.visibility, {
					baselineUserCount: goBaseline.baselineUserCount,
					userCount: go.userCount,
					promptMatches, composerEmpty, documentMatches, taskMatches,
					userKeyPresent: Boolean(newest?.key),
				});
				if (!taskMatches) break;
			}
			predicates.confirmation_within_deadline = timing.now() <= deadline;
			if (!newUserCountAdmissible || !predicates.confirmation_within_deadline ||
				!documentMatches || !conversationModeMatches) break;
			if (newest && hasEcho && (attachmentPasteLines !== undefined || composerEmpty)) {
				timing.trace?.("sent");
				return {
					state: "sent",
					...(page.observeConfirmation && current.conversationPath && { conversationPath: current.conversationPath }),
					visibility: ready.visibility,
					document: before.document,
					userKey: newest.key,
					action: ready.action,
					userText: prompt,
					...(attachmentPasteHash && { attachmentPasteHash, attachmentPasteLines }),
					baselineAssistantKeys: before.assistants.map(({ key }) => key),
					...(!goBaseline && { predicates }),
				};
			}
			await forceHiddenFrame(current.visibility);
			await pauseConfirmation(sampleStarted);
		}
	} catch (error) {
		if (error instanceof ChatCdpInsertionTimeout) {
			timing.trace?.("insertion_timeout");
			timing.trace?.("failed", lastSnapshot?.visibility);
			return {
				state: "failed", reason: "insertion_timeout", cleared: false, composer_left_text: true,
				visibility: lastSnapshot?.visibility ?? null, screenshotPath: null,
			};
		}
		if (!dispatchedVisibility) return finish(error instanceof ChatCdpTargetChanged ? "target_changed" :
			needsAttachment ? "attachment_unconfirmed" : "page_unavailable");
	}
	return finish("send_unconfirmed");
}

function isReplyText(text: string): boolean {
	return Boolean(text.trim()) && !isAnswerNowPlaceholderText(text);
}

type RescanBinding = {
	user_turn_id: string;
	assistant: { state: "complete" | "in_progress"; text: string };
};

export async function rescanChat(
	page: Pick<ChatPage, "observe">,
	expected: string,
	previousDocument?: string,
): Promise<{ bound: RescanBinding | null; reason: string | null }> {
	const deadline = performance.now() + 3_000;
	let observed = false;
	let reason = "prompt_not_found";
	do {
		let snapshot: ChatSnapshot | undefined;
		try {
			snapshot = await page.observe();
		} catch (error) {
			// Reload can briefly remove the old Runtime context.
			if (observed || previousDocument === undefined || !(error instanceof Error) ||
				!/Cannot find (?:default )?context|Execution context was destroyed/i.test(error.message)) throw error;
		}
		if (snapshot && snapshot.document !== previousDocument) {
			observed = true;
			const matches = snapshot.users.filter((turn) => matchesEcho(snapshot, turn, expected));
			if (matches.length === 1) {
				const [user] = matches;
				const nextUser = snapshot.users.find(({ position }) => position > user.position);
				const assistant = snapshot.assistants.find(({ position }) =>
					position > user.position && (!nextUser || position < nextUser.position));
				if (assistant && (!user.chatgptTranscript ||
					assistant.key === `${user.key.slice(0, -":user".length)}:assistant`)) {
					return {
						bound: {
							user_turn_id: user.key,
							assistant: { state: assistant.complete ? "complete" : "in_progress", text: assistant.text },
						},
						reason: null,
					};
				}
			}
			reason = matches.length === 0 ? "prompt_not_found" :
				matches.length > 1 ? "prompt_ambiguous" : "assistant_not_found";
		}
		if (previousDocument === undefined) break;
		await defaultTiming.pause(100);
	} while (performance.now() < deadline);
	if (!observed) throw new Error("The reloaded chat document could not be observed.");
	return { bound: null, reason };
}

function canSettleReply(snapshot: ChatSnapshot, reply: Turn): boolean {
	return !snapshot.busy && (snapshot.dots || reply.complete);
}

export async function waitChat(
	page: ChatPage,
	sent: WaitReceipt,
	options: Timing & {
		onReplying?: (assistantKey: string) => void;
	} = defaultTiming,
): Promise<WaitResult> {
	const timeoutMs = options.timeoutMs ?? WAIT_TIMEOUT_MS;
	const deadline = options.now() + timeoutMs;
	const timeout: WaitTimeout = { state: "uncertain", reason: "wait_timeout", screenshotPath: null };
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const hardLimit = new Promise<WaitTimeout>((resolve) => {
		timer = setTimeout(() => {
			stopped = true;
			resolve(timeout);
		}, timeoutMs);
	});
	const expired = () => stopped || options.now() >= deadline;
	let approvalMode: string | null | undefined;
	const forceHiddenFrame = hiddenFramePoll(page, options, deadline);
	const poll = async (): Promise<WaitResult> => {
		let replying = false;
		let userKey = sent.state === "sent" ? sent.userKey : undefined;
		let stable: { key: string; text: string; since: number } | undefined;
		try {
			while (!expired()) {
				const current = await page.observe();
				const now = options.now();
				if (stopped || now >= deadline) break;
				if (current.document !== sent.document ||
					(sent.state === "sent" && sent.conversationPath !== undefined &&
						current.conversationPath !== sent.conversationPath)) return failure(page, "target_changed");
				if (current.superhuman) {
					approvalMode = current.superhuman.approvalMode;
					const controlLabel = current.superhuman.unknownControl;
					if (controlLabel !== undefined)
						return { state: "failed", reason: "approval_requested", control_label: controlLabel, screenshotPath: null };
					if (approvalMode !== "Ask for approval")
						return { state: "failed", reason: "approval_mode_changed", screenshotPath: null };
				}
				const pauseForReply = async () => {
					await forceHiddenFrame(current.visibility);
					if (!expired()) await options.pause();
				};
				const user = current.superhuman ? current.superhuman.latestUser : current.users.at(-1);
				if (sent.state === "uncertain") {
					if (!current.superhuman || (sent.taskId && current.superhuman.taskId !== sent.taskId))
						return failure(page, "target_changed");
					if (!userKey && current.superhuman.userCount <= sent.baselineUserCount) {
						await pauseForReply();
						continue;
					}
					if (current.superhuman.userCount !== sent.baselineUserCount + 1 || !user)
						return failure(page, "turn_changed");
					const predecessor = current.assistants.filter(({ position }) => position < user.position).at(-1);
					if ((predecessor?.key ?? null) !== sent.baselineLastAssistantKey)
						return failure(page, "turn_changed");
					if (!userKey && current.composer !== "") {
						await pauseForReply();
						continue;
					}
					userKey ??= user.key;
				}
				if (current.dots && !current.users.some(({ key }) => key === userKey)) {
					// The virtualized list can temporarily unmount the confirmed user turn.
					stable = undefined;
					await pauseForReply();
					continue;
				}
				const attachmentName = sent.state === "sent" ? sent.attachmentName : undefined;
				const attachmentPasteHash = sent.state === "sent" ? sent.attachmentPasteHash : undefined;
				const attachmentPasteLines = sent.state === "sent" ? sent.attachmentPasteLines : undefined;
				const matchesPrompt = user && (attachmentPasteLines !== undefined
					? current.claude && matchesPastedLineCount(user, attachmentPasteLines)
					: (matchesEcho(current, user, sent.userText) ||
						(sent.state === "sent" && sent.conversationPath?.startsWith("/c/") &&
							user.key === sent.userKey &&
							matchesGuardedChatgptPrefix(current, user, sent.userText))) &&
					(!attachmentName || (current.claude && user.attachments?.length === 1 &&
						!user.attachments[0]?.pending && user.attachments[0]?.name === attachmentName)) &&
					(!attachmentPasteHash || (current.claude && matchesPastedTurn(user, attachmentPasteHash))));
				if (!user || user.key !== userKey || !matchesPrompt)
					return failure(page, "turn_changed");
				const followsUser = ({ key, position }: Turn) => position > user.position &&
					(sent.state === "sent" ? !sent.baselineAssistantKeys.includes(key) : key !== sent.baselineLastAssistantKey);
				const following = current.dots
					? current.assistants.slice(-1)
					: current.assistants.filter(({ position }) => position > user.position);
				const first = following[0];
				const turnKey = first?.transcriptTurnKey;
				let reply: Turn | undefined;
				if (turnKey !== undefined) {
					// The article order selects the reply. A present key is only a cross-check.
					if (followsUser(first) &&
						(!turnKey || turnKey === user.key || turnKey.startsWith(`${user.key}-`))) {
						reply = first;
					}
				} else {
					const candidates = following.filter(followsUser);
					if (candidates.length > 1) return failure(page, "turn_changed");
					reply = candidates[0];
				}
				if (reply && isReplyText(reply.text)) {
					if (!replying) options.onReplying?.(reply.key);
					replying = true;
					if (!canSettleReply(current, reply)) {
						stable = undefined;
					} else if (!stable || stable.key !== reply.key || stable.text !== reply.text) {
						stable = { key: reply.key, text: reply.text, since: now };
					} else if (now - stable.since >= (options.stableMs ?? TURN_STABLE_MS)) {
						return {
							state: "done",
							userKey: user.key,
							assistantKey: reply.key,
							text: reply.text,
							...(reply.links && { links: reply.links }),
						};
					}
				} else {
					stable = undefined;
				}
				await pauseForReply();
			}
		} catch (error) {
			if (!expired()) return failure(page, error instanceof ChatCdpTargetChanged ? "target_changed" : "page_unavailable");
		}
		return timeout;
	};
	try {
		const result = await Promise.race([poll(), hardLimit]);
		return approvalMode === undefined ? result : { ...result, approval_mode: approvalMode };
	} finally {
		stopped = true;
		clearTimeout(timer);
	}
}

type CompleteTurn = { id: string; role: TurnRole; text: string; complete: true };
type ReadTurnsResult =
	| { turns: CompleteTurn[]; cursor: string }
	| { state: "failed"; reason: "cursor_unavailable"; predicates: ChatPredicates }
	| { state: "failed"; reason: "target_changed" | "wait_timeout" };

/** Read a batch from one document without advancing past a partially rendered turn. */
export async function readChatTurns(
	page: Pick<ChatPage, "observe" | "forceFrame">,
	since: string,
	role: TurnRole,
	options: Timing = defaultTiming,
): Promise<ReadTurnsResult> {
	const timeoutMs = Math.min(options.timeoutMs ?? READ_TURNS_TIMEOUT_MS, READ_TURNS_TIMEOUT_MS);
	const deadline = options.now() + timeoutMs;
	const timeout = { state: "failed", reason: "wait_timeout" } as const;
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const hardLimit = new Promise<ReadTurnsResult>((resolve) => {
		timer = setTimeout(() => {
			stopped = true;
			resolve(timeout);
		}, timeoutMs);
	});
	const expired = () => stopped || options.now() >= deadline;
	const forceHiddenFrame = hiddenFramePoll(page, options, deadline);
	const poll = async (): Promise<ReadTurnsResult> => {
		let document: string | undefined;
		let stable: { turns: CompleteTurn[]; since: number } | undefined;
		while (!expired()) {
			const current = await page.observe();
			if (expired()) break;
			if (document !== undefined && current.document !== document)
				return { state: "failed", reason: "target_changed" };
			document = current.document;

			const visible = [...current.users, ...current.assistants];
			const cursor =
				since === "latest"
					? visible.reduce<Turn | undefined>(
							(latest, turn) => (!latest || turn.position > latest.position ? turn : latest),
							undefined,
						)
					: visible.find(({ key }) => key === since);
			if (!cursor) {
				return {
					state: "failed", reason: "cursor_unavailable",
					predicates: { ...chatReadiness(current), composer_empty: current.composer === "", cursor_present: false },
				};
			}
			if (since === "latest") return { turns: [], cursor: cursor.key };

			if (current.busy) {
				stable = undefined;
			} else {
				const turns: CompleteTurn[] = [];
				const selected = role === "assistant" ? current.assistants : current.users;
				for (const turn of selected) {
					if (turn.position <= cursor.position) continue;
					const eligible =
						role === "assistant"
							? isReplyText(turn.text) && canSettleReply(current, turn)
							: Boolean(turn.text.trim());
					if (!eligible) break;
					turns.push({ id: turn.key, role, text: turn.text, complete: true });
				}
				const last = turns.at(-1);
				if (!last) return { turns, cursor: cursor.key };

				const now = options.now();
				// Leave time for a frame and resampling within the hidden Go CLI target.
				const stableMs = options.stableMs ?? (
					current.superhuman && current.visibility === "hidden" ? HIDDEN_GO_TURNS_STABLE_MS : TURN_STABLE_MS
				);
				if (
					!stable ||
					stable.turns.length !== turns.length ||
					!stable.turns.every(
						({ id, text }, index) => id === turns[index].id && text === turns[index].text,
					)
				) {
					stable = { turns, since: now };
				} else if (now - stable.since >= stableMs) {
					return { turns, cursor: last.id };
				}
			}
			await forceHiddenFrame(current.visibility);
			if (expired()) break;
			await options.pause(deadline - options.now());
		}
		return timeout;
	};
	try {
		return await Promise.race([poll(), hardLimit]);
	} finally {
		stopped = true;
		clearTimeout(timer);
	}
}

export function readChat(done: DoneChat): string {
	return done.text;
}

export type ChatTurnStructure = {
	role: "user" | "assistant";
	keys: { name: string; value: string }[];
	textNodeCount: number;
};

/** Serialized into the page. Only structural fields cross the transport. */
export function inspectChatTurns(
	document: Document,
	visible: (node: Element) => boolean,
	selectors: ChatDomSelectors,
	dots: boolean,
	findTurns = findChatTurns,
): ChatTurnStructure[] {
	const regions = Array.from(document.querySelectorAll(selectors.region)).filter(visible);
	if (regions.length > 1) throw Error("Ambiguous conversation region");
	const root = selectors.superhuman
		? regions[0]?.querySelector(selectors.superhuman.thread) ?? null
		: regions[0] ?? document;
	const names = [
		...(selectors.transcript ? [selectors.transcript.idAttribute] : []),
		"data-turn-key",
		"data-message-id",
		"data-response-body",
		"data-dil-message-id",
		"data-content-search-unit-key",
		"data-chatgpt-search-unit-key",
		"data-testid",
		...(selectors.superhuman ? ["data-message-state"] : []),
	];
	return findTurns(document, root, visible, selectors, dots).map(({ node, role }) => {
		const keys: ChatTurnStructure["keys"] = [];
		for (
			let ancestor: Element | null = node;
			ancestor && ancestor !== root;
			ancestor = ancestor.parentElement
		) {
			for (const name of names) {
				const value = ancestor.getAttribute(name);
				if (!value || (name === "data-testid" && !selectors.superhuman && !value.startsWith("conversation-turn"))) continue;
				keys.push({ name, value });
			}
		}
		const walker = document.createTreeWalker(node, 4); // NodeFilter.SHOW_TEXT
		let textNodeCount = 0;
		while (walker.nextNode()) textNodeCount++;
		return { role, keys, textNodeCount };
	});
}
