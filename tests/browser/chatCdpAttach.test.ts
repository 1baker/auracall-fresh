import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { afterEach, assert, beforeEach, expect, test, vi } from "vitest";
import { sendChat, waitChat, type ChatPage, type ChatTraceDetail } from "../../src/browser/actions/chatCdp.js";
import {
	parseChatCdpPort,
	parseChatTarget,
	withChatCdpPage,
} from "../../src/browser/actions/chatCdpAttach.js";

const cdp = vi.hoisted(() => ({ attach: vi.fn(), list: vi.fn() }));
vi.mock("../../src/browser/cdp.js", () => ({
	// biome-ignore lint/style/useNamingConvention: CDP library API property.
	default: Object.assign(async (...args: unknown[]) => {
		const client = await cdp.attach(...args);
		client.Page ??= {};
		client.Page.getLayoutMetrics ??= async () => ({
			cssLayoutViewport: { clientWidth: 1439, clientHeight: 812 },
		});
		return client;
	}, { List: cdp.list }),
}));

const tab = {
	type: "page",
	url: "https://chatgpt.com/",
	id: "retained",
	webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/retained",
};

let fixturePolicyDir: string;
beforeEach(() => {
	fixturePolicyDir = mkdtempSync(join(tmpdir(), "chat-cdp-terms-"));
	const terms = join(fixturePolicyDir, "terms.txt");
	writeFileSync(terms, randomUUID() + "\n");
	vi.stubEnv("CODEX_OPS_PRIVATE_TERMS", terms);
	vi.stubEnv("CODEX_OPS_CALLER", "fixture");
	vi.stubEnv("CHAT_CDP_PORT", "9333");
	vi.resetAllMocks();
	cdp.list.mockResolvedValue([tab]);
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(fixturePolicyDir, { recursive: true, force: true });
});

async function runChatCdpFixture(args: string[], diagnostic?: object, expectedExit?: "success" | "failure") {
	const argv = process.argv;
	const exitCode = process.exitCode;
	const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
	const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		vi.resetModules();
		process.exitCode = undefined;
		process.argv = ["node", "chat-cdp", ...args];
		await import("../../bin/chat-cdp.js");
		expect(stdout).toHaveBeenCalledOnce();
		if (expectedExit) expect(process.exitCode).toBe(expectedExit === "failure" ? 1 : undefined);
		if (diagnostic) {
			expect(process.exitCode).toBe(1);
			const lines = stderr.mock.calls.map(([line]) => JSON.parse(line));
			expect(lines.filter(line => line.reason)).toEqual([diagnostic]);
		}
		return JSON.parse(stdout.mock.calls[0][0]);
	} finally {
		process.argv = argv;
		process.exitCode = exitCode;
		stdout.mockRestore();
		stderr.mockRestore();
	}
}

function inspectStateFixture(markup: string, url = tab.url, pageUrl = url) {
	const { document } = parseHTML(markup);
	for (const node of document.querySelectorAll("*")) {
		node.getBoundingClientRect = vi.fn().mockReturnValue({ width: 10, height: 10 });
	}
	const evaluate = vi.fn(async ({ expression }: { expression: string }) => ({
		result: { value: runInNewContext(expression, {
			document, location: new URL(pageUrl), performance: { timeOrigin: 123 },
			getComputedStyle: () => ({ visibility: "visible", display: "block" }),
		}) },
	}));
	const Input = { insertText: vi.fn(), dispatchMouseEvent: vi.fn(), dispatchKeyEvent: vi.fn() };
	const bringToFront = vi.fn();
	cdp.list.mockResolvedValue([{ ...tab, url }]);
	cdp.attach.mockResolvedValue({
		Runtime: { evaluate }, Input, Page: { bringToFront }, close: vi.fn().mockResolvedValue(undefined),
	});
	return { evaluate, Input, bringToFront };
}

test("inspect-state reports ChatGPT model and composer length in one passive read", async () => {
	const { evaluate, Input, bringToFront } = inspectStateFixture(
		'<button aria-label="Select ChatGPT model" aria-haspopup="menu"> Astra Pro </button>' +
		'<textarea id="prompt-textarea">hello</textarea>',
	);
	const result = await runChatCdpFixture(["inspect-state", "--provider", "chatgpt", "--tab", tab.id, "--port", "9333"]);
	expect(result).toEqual({ provider: "chatgpt", model_label: "Astra Pro", effort_label: null, composer_length: 5 });
	expect(JSON.stringify(result)).not.toContain("hello");
	expect(evaluate).toHaveBeenCalledOnce();
	expect(Input.insertText).not.toHaveBeenCalled();
	expect(Input.dispatchMouseEvent).not.toHaveBeenCalled();
	expect(Input.dispatchKeyEvent).not.toHaveBeenCalled();
	expect(bringToFront).not.toHaveBeenCalled();
});

test("inspect-state reports the Claude model aria-label and contenteditable length", async () => {
	const { evaluate } = inspectStateFixture(
		'<button aria-label="Model: Fable 5.2">Different visible text</button>' +
		'<div contenteditable="true" class="tiptap ProseMirror" data-testid="chat-input">draft text</div>',
		"https://claude.ai/new",
	);
	expect(await runChatCdpFixture(["inspect-state", "--provider", "claude", "--tab", tab.id]))
		.toEqual({ provider: "claude", model_label: "Fable 5.2", effort_label: null, composer_length: 10 });
	expect(evaluate).toHaveBeenCalledOnce();
});

test("inspect-state returns null for ambiguous models and composers", async () => {
	inspectStateFixture(
		'<button aria-label="Select ChatGPT model" aria-haspopup="menu">Astra Pro</button>' +
		'<button aria-label="Select ChatGPT model" aria-haspopup="menu">Astra</button>' +
		'<textarea id="prompt-textarea">first</textarea><textarea name="prompt-textarea">second</textarea>',
	);
	expect(await runChatCdpFixture(["inspect-state", "--provider", "chatgpt", "--tab", tab.id]))
		.toEqual({ provider: "chatgpt", model_label: null, effort_label: null, composer_length: null });
});

test("inspect-state excludes hidden model buttons and preserves an empty composer length", async () => {
	inspectStateFixture(
		'<div hidden><button aria-label="Select ChatGPT model" aria-haspopup="menu">Hidden</button></div>' +
		'<button aria-label="Select ChatGPT model" aria-haspopup="menu">Astra Pro</button>' +
		'<textarea id="prompt-textarea"></textarea>',
	);
	expect(await runChatCdpFixture(["inspect-state", "--provider", "chatgpt", "--tab", tab.id]))
		.toEqual({ provider: "chatgpt", model_label: "Astra Pro", effort_label: null, composer_length: 0 });
});

test("inspect-state refuses the hub-owned tab before CDP access", async () => {
	const { home } = sharedTabFixture();
	try {
		expect(await runChatCdpFixture(["inspect-state", "--provider", "chatgpt", "--tab", tab.id, "--port", "9333"]))
			.toMatchObject({ state: "failed", reason: "shared_tab_owned_by_hub" });
		expect(cdp.list).not.toHaveBeenCalled();
		expect(cdp.attach).not.toHaveBeenCalled();
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("inspect-state refuses when the attached page has changed origins", async () => {
	const { evaluate } = inspectStateFixture('<textarea id="prompt-textarea">private fixture</textarea>',
		tab.url, "https://example.invalid/");
	expect(await runChatCdpFixture(["inspect-state", "--provider", "chatgpt", "--tab", tab.id], undefined, "failure"))
		.toMatchObject({ state: "failed" });
	expect(evaluate).toHaveBeenCalledOnce();
	await expect(evaluate.mock.results[0].value).rejects.toThrow("Chat target changed");
});

test("CLI refuses a private-term hit before any fake CDP calls", async () => {
	const home = mkdtempSync(join(tmpdir(), "chat-cdp-policy-"));
	const terms = join(home, "terms.txt");
	const prompt = join(home, "prompt.txt");
	const term = "[" + randomUUID() + "]Σ";
	vi.stubEnv("HOME", home);
	vi.stubEnv("CODEX_OPS_PRIVATE_TERMS", terms);
	vi.stubEnv("CODEX_OPS_CALLER", "fixture");
	const evaluate = vi.fn().mockRejectedValue(new Error("Fake CDP stop"));
	const insertText = vi.fn();
	cdp.attach.mockResolvedValue({ Runtime: { evaluate }, Input: { insertText }, close: vi.fn() });
	try {
		writeFileSync(terms, term + "\n");
		writeFileSync(prompt, "Prefix\n" + term.toLowerCase().slice(0, -1) + "ς");
		const result = await runChatCdpFixture(["send", "--tab", tab.id, "--prompt-file", prompt]);
		expect(result.reason).toBe("private_term_hit");
		expect(result.hit_count).toBe(1);
		expect(result.term_indices).toEqual([1]);
		expect(JSON.stringify(result).includes(term.slice(1, -2))).toBe(false);
		expect(cdp.list).not.toHaveBeenCalled();
		expect(cdp.attach).not.toHaveBeenCalled();
		expect(evaluate).not.toHaveBeenCalled();
		expect(insertText).not.toHaveBeenCalled();
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test.for([
	{ scenario: "full fold expands sharp S", terms: "straße", prompt: "STRASSE", expected: "private_term_hit" },
	{ scenario: "full fold expands sharp S in prompt", terms: "STRASSE", prompt: "straße", expected: "private_term_hit" },
	{ scenario: "full fold preserves dotted I", terms: "İstanbul", prompt: "i\u0307stanbul", expected: "private_term_hit" },
	{ scenario: "full fold matches final sigma", terms: "ΟΣ", prompt: "ος", expected: "private_term_hit" },
	{ scenario: "zero-width characters in prompt", terms: "fixture", prompt: "fix\u200b\u200c\u200d\u2060\ufeffture", expected: "private_term_hit" },
	{ scenario: "zero-width characters in term", terms: "fix\u200b\u200c\u200d\u2060\ufeffture", prompt: "fixture", expected: "private_term_hit" },
	{ scenario: "Python skips whitespace-only lines", terms: "\u001c\n\u0085\n\u001d\u001e\u001f\n\u0085fixture\u001c", prompt: "fixture", expected: "private_term_hit", indices: [1] },
	{ scenario: "Python retains lines that fold to empty", terms: "\ufeff\n\u001c\n\u200b\n\u0085\nfixture", prompt: "fixture", expected: "private_term_hit", indices: [3] },
	{ scenario: "retained empty fold never matches", terms: "\ufeff\nfixture", prompt: "\u200b", expected: "target_not_found" },
	{ scenario: "empty terms", terms: "", prompt: "fixture", expected: "private_terms_unavailable" },
	{ scenario: "whitespace-only terms", terms: " \t\r\n\t\n", prompt: "fixture", expected: "private_terms_unavailable" },
	{ scenario: "padded CRLF terms", terms: " \tfixture\t \r\n", prompt: "fixture", expected: "private_term_hit" },
	{ scenario: "full-width term", terms: "ＦＩＸＴＵＲＥ", prompt: "fixture", expected: "private_term_hit" },
	{ scenario: "full-width prompt", terms: "fixture", prompt: "ＦＩＸＴＵＲＥ", expected: "private_term_hit" },
	{ scenario: "invalid UTF-8 regression", terms: Buffer.from([0xc3, 0x28]), prompt: "fixture", expected: "private_terms_unavailable" },
	{ scenario: "unreadable file regression", terms: "fixture", prompt: "fixture", expected: "private_terms_unavailable" },
	{ scenario: "dangling symlink regression", terms: "fixture", prompt: "fixture", expected: "private_terms_unavailable" },
])("CLI checks private-term policy for $scenario", async ({ scenario, terms, prompt, expected, indices = [1] }, { skip }) => {
	if (scenario === "unreadable file regression" && process.getuid?.() === 0) {
		skip("Root can read a mode-000 file.");
	}
	const home = mkdtempSync(join(tmpdir(), "chat-cdp-terms-"));
	const termsPath = join(home, "terms.txt");
	const promptPath = join(home, "prompt.txt");
	vi.stubEnv("HOME", home);
	vi.stubEnv("CODEX_OPS_PRIVATE_TERMS", termsPath);
	vi.stubEnv("CODEX_OPS_CALLER", "fixture");
	cdp.list.mockResolvedValue([]);
	try {
		if (scenario === "dangling symlink regression") {
			symlinkSync(join(home, "missing.txt"), termsPath);
		} else {
			writeFileSync(termsPath, terms);
			if (scenario === "unreadable file regression") chmodSync(termsPath, 0o000);
		}
		writeFileSync(promptPath, prompt);

		const result = await runChatCdpFixture(["send", "--tab", tab.id, "--prompt-file", promptPath], undefined, "failure");
		expect(result.reason).toBe(expected);
		if (expected === "private_term_hit") {
			expect(result.term_indices).toEqual(indices);
			expect(result.hit_count).toBe(indices.length);
		}
		if (expected === "target_not_found") {
			expect(cdp.list).toHaveBeenCalledOnce();
		} else {
			expect(cdp.list).not.toHaveBeenCalled();
		}
		expect(cdp.attach).not.toHaveBeenCalled();
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test.each([
	{ scenario: "bound caller and raw digest regression", expected: "target_not_found" },
	{ scenario: "default terms path", expected: "target_not_found" },
	{ scenario: "different caller", expected: "private_term_hit" },
	{ scenario: "changed terms bytes regression", expected: "private_term_hit" },
	{ scenario: "partial allowance", expected: "private_term_hit" },
	{ scenario: "missing terms", expected: "private_terms_unavailable" },
	{ scenario: "non-file terms", expected: "private_terms_unavailable" },
	{ scenario: "missing caller", expected: "private_terms_unavailable" },
	{ scenario: "malformed allow policy", expected: "allow_file_invalid" },
	{ scenario: "out-of-range index", expected: "allow_file_invalid" },
])("CLI checks private-term policy for $scenario", async ({ scenario, expected }) => {
	const home = mkdtempSync(join(tmpdir(), "chat-cdp-allow-"));
	const terms = join(home, ".local", "state", "private-term-scan", "terms.txt");
	const config = join(home, ".config", "codex-ops");
	const prompt = join(home, "prompt.txt");
	const first = randomUUID();
	const second = randomUUID();
	const bytes = "\u001c\n" + first + "\n\n" + second + "\n\u0085\n";
	vi.stubEnv("HOME", home);
	vi.stubEnv("CODEX_OPS_PRIVATE_TERMS", scenario === "default terms path" ? undefined : terms);
	vi.stubEnv("CODEX_OPS_CALLER", scenario === "missing caller" ? undefined : "fixture");
	cdp.list.mockResolvedValue([]);
	try {
		mkdirSync(join(home, ".local", "state", "private-term-scan"), { recursive: true });
		mkdirSync(config, { recursive: true });
		if (scenario === "non-file terms") mkdirSync(terms);
		else if (scenario !== "missing terms") writeFileSync(terms, scenario === "changed terms bytes regression" ? bytes + "\n" : bytes);
		writeFileSync(prompt, first + "\n" + second.toUpperCase());
		const indices = scenario === "out-of-range index" ? [1, 2, 3] : scenario === "partial allowance" ? [1] : [1, 2];
		const policy = { version: 1, entries: [{
			caller: scenario === "different caller" ? "other" : "fixture",
			indices,
			terms_sha256: createHash("sha256").update(bytes).digest("hex"),
			ticket: "fixture",
		}] };
		writeFileSync(join(config, "chat-send-allow.json"),
			scenario === "malformed allow policy" ? JSON.stringify({ version: 1, entries: null }) : JSON.stringify(policy));

		const result = await runChatCdpFixture(["send", "--tab", tab.id, "--prompt-file", prompt], undefined, "failure");
		expect(result.reason).toBe(expected);
		if (expected === "target_not_found") {
			expect(cdp.list).toHaveBeenCalledOnce();
		} else {
			expect(cdp.list).not.toHaveBeenCalled();
		}
		if (expected === "private_term_hit") {
			const expectedIndices = scenario === "partial allowance" ? [2] : [1, 2];
			expect(result.term_indices).toEqual(expectedIndices);
			expect(result.hit_count).toBe(expectedIndices.length);
		}
		const verdict = JSON.stringify(result).toLowerCase();
		expect(verdict.includes(first) || verdict.includes(second)).toBe(false);
		expect(cdp.attach).not.toHaveBeenCalled();
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

function sharedTabFixture() {
	const home = mkdtempSync(join(tmpdir(), "chat-cdp-shared-"));
	vi.stubEnv("HOME", home);
	const directory = join(home, ".config", "codex-ops");
	mkdirSync(directory, { recursive: true });
	const binding = join(directory, "shared-chatgpt-tab.json");
	const derpyPath = "/dots/01234567890123456789012345678901~01234567890123456789012345678901";
	const raw = JSON.stringify({ port: 9333, tabId: "retained", chatgptPath: "/c/fixture", derpyPath });
	writeFileSync(binding, raw, { mode: 0o600, flag: "wx" });
	const prompt = join(directory, "fixture-prompt.txt");
	writeFileSync(prompt, "fixture", { mode: 0o600, flag: "wx" });
	return { home, binding, prompt, raw, derpyPath };
}

test("guarded send refuses navigation at the typing boundary", async () => {
	const home = mkdtempSync(join(tmpdir(), "chat-cdp-guard-"));
	vi.stubEnv("HOME", home);
	const prompt = join(home, "prompt.txt");
	writeFileSync(prompt, "Reply OK");
	const path = "/c/fixture";
	let location = new URL(path, tab.url);
	const { document } = parseHTML(readFileSync(new URL("../fixtures/chat-cdp/current.html", import.meta.url), "utf8"));
	const composer = document.querySelector<HTMLElement>('[role="textbox"]')!;
	const insertText = vi.fn();
	const dispatchKeyEvent = vi.fn();
	const click = vi.fn();
	const send = document.querySelector("button");
	if (send) send.click = click;
	for (const node of document.querySelectorAll("*")) {
		node.getBoundingClientRect = vi.fn().mockReturnValue({ width: 10, height: 10 });
	}
	Object.defineProperty(document, "visibilityState", { value: "visible" });
	cdp.list.mockResolvedValue([{ ...tab, url: location.href }]);
	cdp.attach.mockResolvedValue({
		close: vi.fn().mockResolvedValue(undefined),
		Input: { insertText, dispatchKeyEvent },
		Page: { bringToFront: vi.fn().mockResolvedValue(undefined) },
		Runtime: { evaluate: async ({ expression }: { expression: string }) => {
			if (expression.includes("Composer changed")) location = new URL("/c/other", tab.url);
			return { result: { value: runInNewContext(expression, {
				document, location, performance: { timeOrigin: 123 },
				getComputedStyle: () => ({ visibility: "visible", display: "block" }),
			}) } };
		} },
	});
	try {
		expect(await runChatCdpFixture([
			"send", "--tab=retained", "--expected-path", path, "--prompt-file", prompt,
		])).toMatchObject({ state: "failed", reason: "target_changed" });
		expect(cdp.attach).toHaveBeenCalledOnce();
		expect(insertText).not.toHaveBeenCalled();
		expect(dispatchKeyEvent).not.toHaveBeenCalled();
		expect(click).not.toHaveBeenCalled();
		expect(composer.textContent).toBe("");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("guarded wait uses the receipt target and refuses a conversation change", async () => {
	const home = mkdtempSync(join(tmpdir(), "chat-cdp-wait-guard-"));
	vi.stubEnv("HOME", home);
	const path = "/c/fixture";
	const receipt = join(home, "receipt.json");
	writeFileSync(receipt, JSON.stringify({
		state: "sent", document: "123", userKey: "user", action: "click", userText: "fixture",
		baselineAssistantKeys: [], tabId: tab.id, port: 9333, expectedPath: path,
	}));
	cdp.list.mockResolvedValue([{ ...tab, url: new URL(path, tab.url).href }]);
	const evaluate = vi.fn(async ({ expression }: { expression: string }) => ({
		result: { value: runInNewContext(expression, {
			location: new URL(expression.includes("dom.snapshot") ? "/c/other" : path, tab.url),
			document: {},
			performance: { timeOrigin: 123 },
		}) },
	}));
	cdp.attach.mockResolvedValue({ close: vi.fn().mockResolvedValue(undefined), Runtime: { evaluate } });
	try {
		expect(await runChatCdpFixture(["wait", "--receipt", receipt, "--expected-path", "/c/other"]))
			.toMatchObject({ state: "failed", reason: "target_changed" });
		expect(cdp.attach).not.toHaveBeenCalled();
		expect(await runChatCdpFixture(["wait", "--receipt", receipt, "--expected-path", path]))
			.toMatchObject({ state: "failed", reason: "target_changed" });
		expect(cdp.attach).toHaveBeenCalledOnce();
		expect(evaluate.mock.calls.some(([{ expression }]) => expression.includes("dom.snapshot"))).toBe(true);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("guarded turns returns only the requested window of text and status alone carries no text", async () => {
	const path = "/c/fixture";
	const location = new URL(path, tab.url);
	const { document } = parseHTML(`<main role="region" aria-label="Conversation">
		<section data-turn-key="user"><div data-user-message-bubble="true">Fixture prompt</div></section>
		<section data-turn-key="assistant"><div data-message-author-role="assistant">Fixture reply</div></section>
	</main><form data-chatgpt-composer><div role="textbox" contenteditable="true"></div></form>`);
	for (const node of document.querySelectorAll("*")) {
		node.getBoundingClientRect = vi.fn().mockReturnValue({ width: 10, height: 10 });
	}
	cdp.list.mockResolvedValue([{ ...tab, url: location.href }]);
	cdp.attach.mockResolvedValue({
		close: vi.fn().mockResolvedValue(undefined),
		Runtime: { evaluate: async ({ expression }: { expression: string }) => ({
			result: { value: runInNewContext(expression, {
				document, location, performance: { timeOrigin: 123 },
				getComputedStyle: () => ({ visibility: "visible", display: "block" }),
			}) },
		}) },
	});
	const args = ["turns", "--tab=retained", "--expected-path", path];
	expect(await runChatCdpFixture([...args, "--last=0"]))
		.toEqual({ state: "idle", composer_empty: true, articles: 2,
			last_turns: [{ user: true, chars: 14 }, { user: false, chars: 13 }], turns: [] });
	expect(await runChatCdpFixture([...args, "--last=1"])).toMatchObject({
		turns: [{ key: "assistant", user: false, text: "Fixture reply" }],
	});
});

test.each(["owned", "mode", "hardlink", "symlink", "oversize", "duplicate", "unknown"])(
	"standalone chat-cdp send refuses the %s hub binding before attach",
	async (variant) => {
		const { home, binding, prompt, raw } = sharedTabFixture();
		try {
			if (variant === "mode") chmodSync(binding, 0o644);
			if (variant === "hardlink") linkSync(binding, `${binding}.other`);
			if (variant === "symlink") {
				writeFileSync(`${binding}.other`, raw, { mode: 0o600 });
				rmSync(binding);
				symlinkSync(`${binding}.other`, binding);
			}
			if (variant === "oversize") writeFileSync(binding, raw.padEnd(4097));
			if (variant === "duplicate") writeFileSync(binding, raw.replace('"port":9333', '"port":9333,"port":9333'));
			if (variant === "unknown") writeFileSync(binding, raw.replace("{", '{"extra":true,'));
			expect(await runChatCdpFixture(["send", "--tab=retained", "--prompt-file", prompt]))
				.toMatchObject({
					state: "failed",
					reason: variant === "owned" ? "shared_tab_owned_by_hub" : "shared_chat_tab_invalid",
				});
			expect(cdp.attach).not.toHaveBeenCalled();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform !== "linux")("hub navigation requires the inherited exclusive tab lock", async () => {
	const { home } = sharedTabFixture();
	const locks = join(home, ".local", "state", "codex-ops", "comms");
	mkdirSync(locks, { recursive: true });
	const key = createHash("sha256").update('[9333, "retained"]').digest("hex");
	const fd = openSync(join(locks, `tab-${key}.lock`), "wx", 0o600);
	try {
		const hubSend = ["hub-send", "--target=current", "--provider=chatgpt", "--tab=retained",
			"--port=9333", "--endpoint=chatgpt", `--hub-lock-fd=${fd}`,
			"--prompt-file", join(home, ".config", "codex-ops", "fixture-prompt.txt")];
		expect(await runChatCdpFixture(hubSend)).toMatchObject({ reason: "shared_tab_owned_by_hub" });
		const args = ["hub-navigate", "--port=9333", "--tab=retained", "--endpoint=chatgpt", `--hub-lock-fd=${fd}`];
		expect(await runChatCdpFixture(args)).toMatchObject({ reason: "shared_tab_owned_by_hub" });
		expect(cdp.list).not.toHaveBeenCalled();
		const locked = spawnSync("flock", ["-x", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
		expect(locked.status).toBe(0);
		const term = randomUUID();
		writeFileSync(join(fixturePolicyDir, "terms.txt"), term);
		writeFileSync(join(home, ".config", "codex-ops", "fixture-prompt.txt"), term);
		const refusal = await runChatCdpFixture(hubSend);
		expect(refusal.reason).toBe("private_term_hit");
		expect(refusal.hit_count).toBe(1);
		expect(refusal.term_indices).toEqual([1]);
		expect(JSON.stringify(refusal).includes(term)).toBe(false);
		expect(cdp.list).not.toHaveBeenCalled();
		expect(cdp.attach).not.toHaveBeenCalled();
		cdp.attach.mockResolvedValue({
			close: vi.fn().mockResolvedValue(undefined),
			Runtime: { evaluate: async () => ({ result: { value: true } }) },
		});
		expect(await runChatCdpFixture(args)).toEqual({ state: "ready" });
		expect(cdp.attach).toHaveBeenCalledOnce();
	} finally {
		closeSync(fd);
		rmSync(home, { recursive: true, force: true });
	}
});

test.each(["chatgpt", "derpy", "ambiguous", "wrong-chat"])("hub navigation uses the visible sidebar for %s", async (endpoint) => {
	const chat = "/c/fixture";
	const dots = "/dots/01234567890123456789012345678901~01234567890123456789012345678901";
	const regular = endpoint === "chatgpt" || endpoint === "wrong-chat";
	const destination = regular ? chat : dots;
	let location = new URL(regular ? dots : chat, tab.url);
	const { document } = parseHTML(`<html><body>
		<button data-testid="open-sidebar-button">Open sidebar</button>
		<nav hidden>
			<a href="${chat}">Fixture chat</a>
			<button data-sidebar-destination data-sidebar-cycle-item>Derpy</button>
			${endpoint === "ambiguous" ? "<button data-sidebar-destination data-sidebar-cycle-item>Derpy</button>" : ""}
		</nav>
		<main><a href="${chat}">Conversation link</a></main>
	</body></html>`);
	const controls = [...document.querySelectorAll("button, a")];
	const points = new Map(controls.map((node, index) => [index + 1, node]));
	for (const [x, node] of points) {
		Object.defineProperty(node, "innerText", { value: node.textContent });
		node.getBoundingClientRect = vi.fn().mockReturnValue({ left: x - 1, top: 0, width: 2, height: 2 });
	}
	Object.defineProperty(document, "elementFromPoint", { value: (x: number) => points.get(x) });
	const clicks: string[] = [];
	const navigate = vi.fn();
	const bringToFront = vi.fn();
	cdp.attach.mockResolvedValue({
		close: vi.fn().mockResolvedValue(undefined),
		Page: { navigate, bringToFront },
		Runtime: { evaluate: async ({ expression }: { expression: string }) => {
			try {
				return { result: { value: runInNewContext(expression, {
					document, location, URL, performance: { timeOrigin: 123 },
					getComputedStyle: () => ({ visibility: "visible", display: "block" }),
				}) } };
			} catch {
				return { result: {}, exceptionDetails: {} };
			}
		} },
		Input: { dispatchMouseEvent: async ({ x, type }: { x: number; type: string }) => {
			if (type !== "mouseReleased") return;
			const node = points.get(x);
			clicks.push(node?.textContent ?? "");
			if (!node) return;
			if (node.matches("[data-testid=open-sidebar-button]")) {
				document.querySelector("nav")?.removeAttribute("hidden");
			} else if (node.closest("nav")) {
				location = new URL(endpoint === "wrong-chat" ? "/c/other" : node.getAttribute("href") ?? dots, tab.url);
			}
		} },
	});
	let elapsed = 0;
	const clock = endpoint === "wrong-chat" ? vi.spyOn(performance, "now").mockImplementation(() => {
		elapsed += 15_000;
		return elapsed;
	}) : undefined;
	try {
		const result = withChatCdpPage({
			port: 9333, target: "current", tabId: tab.id, provider: "chatgpt", visibleDestination: destination,
		}, async () => location.pathname);
		if (endpoint === "ambiguous" || endpoint === "wrong-chat") {
			await expect(result).rejects.toMatchObject({ reason: "target_unavailable" });
			expect(clicks).toEqual(endpoint === "ambiguous" ? ["Open sidebar"] : ["Open sidebar", "Fixture chat"]);
		} else {
			await expect(result).resolves.toBe(destination);
			expect(clicks).toEqual(["Open sidebar", regular ? "Fixture chat" : "Derpy"]);
		}
		expect(navigate).not.toHaveBeenCalled();
		expect(bringToFront).toHaveBeenCalledOnce();
	} finally {
		clock?.mockRestore();
	}
});

test("chat-cdp resolves its named session and fails closed before CDP when absent", async () => {
	const dir = mkdtempSync(join(tmpdir(), "chat-cdp-inventory-"));
	const launcher = join(dir, "agent-browser");
	const browser = {
		activeSessionIds: ["session:fixture:profile:1"],
		cdpEndpoint: "ws://127.0.0.1:46261/devtools/browser/current",
	};
	function inventory(browsers: (typeof browser)[]) {
		const response = JSON.stringify({ data: { browsers } });
		writeFileSync(launcher,
			`#!/bin/sh
[ "$*" = 'service browsers --json' ] || exit 1
printf '%s' '${response}'
`,
			{ mode: 0o700 },
		);
	}
	try {
		vi.stubEnv("PATH", dir);
		vi.stubEnv("CHAT_CDP_SESSION", "fixture");
		vi.stubEnv("CHAT_CDP_PORT", undefined);
		inventory([{ ...browser, activeSessionIds: ["session:fixture-other:profile:1"] }, browser]);
		cdp.list.mockResolvedValue([]);
		const args = ["turns", "--tab", "retained", "--role", "assistant", "--since", "latest"];
		expect(await runChatCdpFixture(args)).toMatchObject({ reason: "target_not_found" });
		expect(cdp.list).toHaveBeenCalledExactlyOnceWith({ host: "127.0.0.1", port: 46261 });
		cdp.list.mockClear();

		const receipt = join(dir, "receipt.json");
		writeFileSync(receipt, JSON.stringify({
			state: "sent", document: "fixture", userKey: "user", action: "click",
			baselineAssistantKeys: [], userText: "fixture", tabId: "retained", port: 46260, session: "fixture",
		}));
		expect(await runChatCdpFixture(["wait", "--receipt", receipt]))
			.toMatchObject({ reason: "chat_cdp_receipt_port_mismatch" });
		inventory([browser, browser]);
		expect(await runChatCdpFixture(args)).toMatchObject({ reason: "chat_cdp_session_ambiguous" });
		inventory([]);
		expect(await runChatCdpFixture(args)).toMatchObject({ reason: "chat_cdp_session_absent" });
		expect(cdp.list).not.toHaveBeenCalled();
		vi.stubEnv("CHAT_CDP_PORT", "45000");
		expect(await runChatCdpFixture([...args, "--port", "45001"]))
			.toMatchObject({ reason: "target_not_found" });
		expect(cdp.list).toHaveBeenCalledExactlyOnceWith({ host: "127.0.0.1", port: 45001 });
	} finally {
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	}
});

test.each([undefined, "fixture-session"])("CLI send attaches through inventory for session %s", async (sessionOverride) => {
	const dir = mkdtempSync(join(tmpdir(), "chat-cdp-send-inventory-"));
	const session = sessionOverride ?? "chromiumq-2";
	const inventory = {
		data: { browsers: [
			{ activeSessionIds: ["session:unrelated:profile:1"], cdpEndpoint: "ws://127.0.0.1:9333/devtools/browser/unrelated" },
			{ activeSessionIds: [`session:${session}:profile:1`], cdpEndpoint: "ws://127.0.0.1:46261/devtools/browser/fixture", health: "reconnecting" },
		] },
	};
	try {
		writeFileSync(join(dir, "agent-browser"),
			`#!/bin/sh
[ "$*" = 'service browsers --json' ] || exit 1
printf '%s' '${JSON.stringify(inventory)}'
`,
			{ mode: 0o700 },
		);
		const promptFile = join(dir, "prompt.txt");
		writeFileSync(promptFile, "Reply OK");
		vi.stubEnv("PATH", dir);
		vi.stubEnv("CHAT_CDP_SESSION", sessionOverride);
		vi.stubEnv("CHAT_CDP_PORT", undefined);
		// Compare transport arguments without opening a socket or dispatching a prompt.
		cdp.attach.mockRejectedValue(new Error("fixture stops at attach"));
		const args = ["send", "--tab", tab.id, "--prompt-file", promptFile];
		expect(await runChatCdpFixture(args)).toMatchObject({ reason: "connection_failed" });
		expect(await runChatCdpFixture([...args, "--port", "46261"])).toMatchObject({ reason: "connection_failed" });
		const endpoint = { host: "127.0.0.1", port: 46261 };
		const attach = { ...endpoint, local: true, target: "ws://127.0.0.1:46261/devtools/page/retained" };
		expect(cdp.list.mock.calls).toEqual([[endpoint], [endpoint]]);
		expect(cdp.attach.mock.calls).toEqual([[attach], [attach]]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("activation failure closes the exact target before the menu callback", async () => {
	const close = vi.fn().mockResolvedValue(undefined);
	const bringToFront = vi.fn().mockRejectedValue(new Error("fixture activation failure"));
	cdp.attach.mockResolvedValue({
		close, Page: { bringToFront },
		Runtime: { evaluate: vi.fn().mockResolvedValue({ result: { value: true } }) },
	});
	const use = vi.fn();
	await expect(withChatCdpPage({ port: 9333, target: "current", activateForMenus: true }, use))
		.rejects.toMatchObject({ reason: "target_unavailable" });
	expect(bringToFront).toHaveBeenCalledOnce();
	expect(use).not.toHaveBeenCalled();
	expect(close).toHaveBeenCalledOnce();
});

test("ambiguous retained pages fail before making the attach call", async () => {
	cdp.list.mockResolvedValue([tab, { ...tab, id: "other" }]);
	await expect(withChatCdpPage({ port: 9333, target: "current" }, vi.fn())).rejects.toThrow(
		/exactly one/,
	);
	expect(cdp.attach).not.toHaveBeenCalled();
});

const claudeUrl = "https://claude.ai/chat/01000000-0000-4000-8000-000000000000";
const claudeUserId = "10000000-0000-4000-8000-000000000001";

test.each([
	{ urlTarget: false, hidden: false },
	{ urlTarget: false, hidden: false, guarded: true, insertionDelay: 10_100, transition: "chatgpt" },
	{ urlTarget: false, hidden: false, guarded: true, insertionDelay: 60_100 },
	{ urlTarget: false, hidden: false, guarded: true, transition: "chatgpt" },
	{ urlTarget: false, hidden: false, guarded: true, transition: "chatgpt", truncatedEcho: "full" },
	{ urlTarget: false, hidden: false, guarded: true, transition: "chatgpt", truncatedEcho: "collapsed" },
	{ urlTarget: false, hidden: false, guarded: true, transition: "chatgpt", truncatedEcho: "short" },
	{ urlTarget: false, hidden: false, guarded: true, transition: "chatgpt", truncatedEcho: "wrong" },
	{ urlTarget: false, hidden: false, guarded: true, transition: "chatgpt", truncatedEcho: "two-turns" },
	{ urlTarget: false, hidden: false, guarded: true, transition: "chatgpt", truncatedEcho: "draft" },
	{ urlTarget: false, hidden: false, guarded: true, transition: "existing", truncatedEcho: "full" },
	{ urlTarget: false, hidden: false, guarded: true, transition: "existing" },
	{ urlTarget: false, hidden: false, guarded: true, transition: "cli", truncatedEcho: "full" },
	{ urlTarget: false, hidden: false, guarded: true, transition: "cli" },
	{ urlTarget: false, hidden: false, guarded: true, claude: true, transition: "cli" },
	{ urlTarget: false, hidden: true, guarded: true, claude: true },
	{ urlTarget: false, hidden: false, guarded: true, transition: "before-click" },
	{ urlTarget: false, hidden: true, guarded: true, claude: true, transition: "claude" },
	{ urlTarget: false, hidden: false, guarded: true, transition: "intermediate" },
	{ urlTarget: false, hidden: false, guarded: true, transition: "second-id" },
	{ urlTarget: false, hidden: false, guarded: true, transition: "unrelated" },
	{ urlTarget: false, hidden: false, guarded: true, transition: "document" },
	{ urlTarget: false, hidden: false, guarded: true, transition: "origin" },
	{ urlTarget: true, hidden: false },
	{ urlTarget: true, hidden: false, dotsControl: "external" },
	{ urlTarget: true, hidden: false, dotsControl: "external", dotsEcho: "matching" },
	{ urlTarget: true, hidden: false, dotsControl: "external", dotsEcho: "matching", guarded: true },
	{ urlTarget: true, hidden: false, dotsControl: "external", dotsEcho: "matching", guarded: true, guardedCode: "matching" },
	{ urlTarget: true, hidden: false, dotsControl: "external", dotsEcho: "matching", guarded: true, guardedCode: "changed" },
	{ urlTarget: true, hidden: false, dotsControl: "external", dotsEcho: "changed" },
	{ urlTarget: true, hidden: false, dotsControl: "external", dotsEcho: "old-key" },
	{ urlTarget: true, hidden: false, dotsControl: "external", dotsEcho: "assistant-only" },
	{ urlTarget: true, hidden: false, dotsControl: "ambiguous" },
	{ urlTarget: true, hidden: false, dotsControl: "hidden" },
	{ urlTarget: true, hidden: false, dotsControl: "disabled" },
	{ urlTarget: false, hidden: true },
	{ urlTarget: true, hidden: true, claude: true },
	{ urlTarget: false, hidden: true, claude: true },
	{ urlTarget: true, hidden: true, claude: true, navigateNew: true },
	{ urlTarget: false, hidden: true, claude: true, quote: "rendered blockquote" },
	{ urlTarget: false, hidden: true, claude: true, quote: "wrong rendered blockquote" },
	{ urlTarget: false, hidden: true, claude: true, quote: "single-line rendered blockquote", singleLine: true },
	{ urlTarget: false, hidden: true, claude: true, quote: "wrong single-line rendered blockquote", singleLine: true },
])("the attach adapter dispatches once ($urlTarget URL target, $hidden hidden, Claude $claude, new $navigateNew, $quote, dots $dotsControl, receipt $dotsEcho, guarded $guarded, code $guardedCode, insertion delay $insertionDelay, transition $transition, echo $truncatedEcho)", async ({ urlTarget, hidden, claude, navigateNew, quote, singleLine, dotsControl, dotsEcho, guarded, guardedCode, insertionDelay, transition, truncatedEcho }) => {
	const chatgptPath = "/c/01000000-0000-4000-8000-000000000000";
	const url = transition === "existing" ? new URL(chatgptPath, tab.url).href
		: claude ? (transition ? "https://claude.ai/new" : claudeUrl) : urlTarget
		? "https://chatgpt.com/dots/12345678-1234-4abc-9def-123456789abc~fedcba9876543210fedcba9876543210"
		: tab.url;
	cdp.list.mockResolvedValue([{ ...tab, url }]);
	const { document, window } = parseHTML(
		readFileSync(new URL(`../fixtures/chat-cdp/${claude ? "claude-composer" : "current"}.html`, import.meta.url), "utf8"),
	);
	const composer = document.querySelector<HTMLElement>(claude ? '[data-testid="chat-input"]' : '[role="textbox"]');
	const conversation = document.querySelector(claude ? '[data-testid="pane-scroller"]' : "main");
	const claudeSend = document.querySelector<HTMLButtonElement>('[data-testid="chat-input-send"]');
	assert(composer && conversation);
	const visibility = hidden ? "hidden" : "visible";
	Object.defineProperty(document, "visibilityState", { value: visibility });
	// LinkeDOM collapses whitespace in innerText even for the pre-wrapped composer.
	if (quote || dotsEcho) Object.defineProperty(composer, "innerText", { get: () => composer.textContent });
	const wrongEcho = quote?.startsWith("wrong") ?? false;
	const quotedBody = singleLine ? "> First line" : "> First line\n> Second line";
	const codeHeader = "Fixture [dots-cli 0123456789abcdef0123456789abcdef]";
	const codeBody = "left + right";
	const fence = String.fromCharCode(96).repeat(3);
	const prompt = truncatedEcho ? "0123456789".repeat(5800) : guardedCode ? [codeHeader, "", fence, codeBody, fence].join("\n")
		: dotsEcho ? `Reply OK\n${quotedBody}` : quote ? `Reply OK\n\n${quotedBody}` : "Reply OK";
	const dotsUser = (key: string, content: string) =>
		`<div data-message-id="${key}" aria-describedby="fixture-user-sender"><div data-fitted-message-text="true">${content}</div></div>`;
	const dotsAssistant = (key: string) =>
		`<div data-message-id="${key}" aria-describedby="fixture-assistant-sender"><p>Fixture reply</p></div>`;
	const renderedBody = singleLine
		? (wrongEcho ? "Different line" : "First line")
		: `First line\n${wrongEcho ? "Different line" : "Second line"}`;
	const prefix = prompt.slice(0, truncatedEcho === "short" ? 1_999 : 10_240);
	const echo = truncatedEcho === "wrong" ? `X${prefix.slice(1)}`
		: truncatedEcho === "collapsed" ? `${prefix}<button>Show more</button>`
		: truncatedEcho ? prefix : quote
		? `<p>Reply OK</p> <blockquote><p>${renderedBody}</p></blockquote>`
		: "<p>Reply OK</p>";
	const reachedPath = claude ? new URL(claudeUrl).pathname : chatgptPath;
	let directClicks = 0;
	let confirmationReads = 0;
	let submitted = false;
	const userTurn = (key: string) =>
		`<section data-turn-key="${key}"><div data-turn-transcript="live"><div data-transcript-key="user-message-${key}"><div data-accepted-prompt-id="${key}">${echo}</div></div></div></section>`;
	const submit = () => {
		submitted = true;
		if (transition) location.pathname = transition === "intermediate" || transition === "unrelated" ? "/c/loading" : reachedPath;
		if (transition === "document") timeOrigin++;
		if (transition === "origin") location = new URL(reachedPath, "https://example.test");
		composer.textContent = truncatedEcho === "draft" ? "Draft remains" : "";
		if (dotsEcho) {
			const rendered = guardedCode
				? `<p>${codeHeader}</p><pre><code>${guardedCode === "matching" ? codeBody : "left - right"}</code></pre>`
				: `<p>Reply OK</p>

<p>First line
${dotsEcho === "changed" ? "Different line" : "Second line"}</p>`;
			if (dotsEcho === "old-key") {
				conversation.querySelector('[data-message-id="prior-user"]')?.remove();
			}
			const echoedUser = dotsEcho === "assistant-only"
				? ""
				: dotsUser(dotsEcho === "old-key" ? "prior-user" : "new-user", rendered);
			conversation.innerHTML += echoedUser + dotsAssistant("new-assistant");
		} else {
			conversation.innerHTML = claude
				? `<article data-transcript-row="true" data-perf-row="human" data-of="${claudeUserId}"><div data-cds="UserMessage" data-turn-key="${claudeUserId}"><div data-testid="user-message">${echo}</div></div></article>`
				: truncatedEcho
					? userTurn("sent") + (truncatedEcho === "two-turns" ? userTurn("extra") : "")
					: '<section data-turn-key="sent"><div data-user-message-bubble="true">Reply OK</div></section>';
		}
		for (const node of conversation.querySelectorAll("*")) {
			Object.defineProperty(node, "getBoundingClientRect", {
				value: () => ({ width: 10, height: 10 }),
			});
		}
	};
	const clickExpected = hidden || dotsControl === "external" || Boolean(transition || insertionDelay);
	let dotsSend: HTMLButtonElement | undefined;
	if (clickExpected || dotsControl) {
		const send = claudeSend ?? document.createElement("button");
		if (!claudeSend) send.setAttribute("aria-label", "Send");
		// Synthetic mouse events have no submit handler in the hidden fixture.
		send.click = () => {
			directClicks++;
			submit();
		};
		if (dotsControl) {
			const form = composer.parentElement;
			assert(form && form.matches("form"));
			form.replaceWith(composer);
			conversation.after(send);
			send.setAttribute("disabled", "");
			if (dotsControl === "external") dotsSend = send;
			if (dotsControl === "hidden") {
				send.removeAttribute("disabled");
				send.setAttribute("hidden", "");
			}
			if (dotsControl === "ambiguous") {
				send.removeAttribute("disabled");
				send.after(send.cloneNode());
			}
		} else if (!claudeSend) composer.parentElement?.append(send);
	}
	if (dotsEcho) {
		conversation.innerHTML = '<span id="fixture-user-sender">You</span><span id="fixture-assistant-sender">Derpy</span>' +
			dotsUser("prior-user", "<p>Previous prompt</p>") + dotsAssistant("prior-assistant");
	} else if (urlTarget && !claude) {
		conversation.innerHTML =
			'<section data-turn-key="old"><div data-user-message-bubble="true">Old</div></section>' +
			'<section data-turn-key="latest"><div data-user-message-bubble="true">Latest</div></section>';
	}
	composer.focus = () => {
		Object.defineProperty(document, "activeElement", { value: composer });
	};
	const close = vi.fn().mockResolvedValue(undefined);
	const bringToFront = vi.fn();
	let location = new URL(url);
	let timeOrigin = 123;
	const navigate = vi.fn(async ({ url: destination }: { url: string }) => {
		if (!navigateNew) return { errorText: "The already-open page was reloaded" };
		location = new URL(destination);
		timeOrigin++;
		return { loaderId: "fixture-new" };
	});
	const insertInPage = vi.fn((_operation: string, _ui: boolean, text: string) => {
		composer.textContent = text;
		claudeSend?.removeAttribute("disabled");
		dotsSend?.removeAttribute("disabled");
		return true;
	});
	Object.defineProperty(document, "execCommand", { value: insertInPage });
	const events: string[] = [];
	cdp.attach.mockResolvedValue({
		close,
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Page: { navigate, bringToFront },
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Runtime: {
			evaluate: async ({ expression }: { expression: string }) => {
				if (transition === "before-click" && expression.includes("dom.send.click()")) location.pathname = reachedPath;
				if (submitted && expression.includes("return { ...dom.snapshot, document: identity")) {
					confirmationReads++;
					if (transition === "intermediate" && confirmationReads === 2) location.pathname = reachedPath;
					if (transition === "second-id" && confirmationReads === 1) composer.textContent = prompt;
					if (transition === "second-id" && confirmationReads === 2) {
						location.pathname = reachedPath.replace(/0$/, "1");
						composer.textContent = "";
					}
					if (transition === "second-id" && confirmationReads === 3) location.pathname = reachedPath;
				}
				if (urlTarget && expression.includes("Send evidence changed")) {
					conversation.querySelector('[data-turn-key="old"]')?.remove();
				}
				const response = {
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
							location,
							performance: { timeOrigin },
							getComputedStyle: () => ({ visibility: "visible", display: "block" }),
						}),
					},
				};
				if (insertionDelay && expression.includes('document.execCommand("insertText"')) {
					await new Promise<void>((resolve) => setTimeout(resolve, insertionDelay));
				}
				return response;
			},
		},
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Input: {
			insertText: async ({ text }: { text: string }) => {
				composer.textContent = text;
				claudeSend?.removeAttribute("disabled");
				dotsSend?.removeAttribute("disabled");
			},
			dispatchKeyEvent: async ({ type }: { type: string }) => {
				events.push(type);
				if (!hidden && !dotsControl && type === "keyDown") submit();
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
	if (transition === "cli") {
		const promptFile = join(fixturePolicyDir, "prompt.txt");
		writeFileSync(promptFile, prompt);
		const receipt = await runChatCdpFixture([
			"send", "--tab", tab.id, "--expected-path", new URL(url).pathname, "--prompt-file", promptFile,
			...(claude ? ["--provider", "claude"] : []),
		], undefined, "success");
		expect(receipt).toMatchObject({ state: "sent", expectedPath: reachedPath });
		const receiptFile = join(fixturePolicyDir, "receipt.json");
		writeFileSync(receiptFile, JSON.stringify(receipt));
		cdp.list.mockResolvedValue([{ ...tab, url: location.href }]);
		if (truncatedEcho) {
			const assistant = document.createElement("section");
			assistant.setAttribute("data-turn-key", "reply");
			assistant.innerHTML = '<div data-turn-transcript="live"><div data-transcript-key="assistant-message-reply"><div class="markdown">Fixture reply</div></div></div>';
			for (const node of assistant.querySelectorAll("*")) {
				Object.defineProperty(node, "getBoundingClientRect", { value: () => ({ width: 10, height: 10 }) });
			}
			conversation.append(assistant);
			const waitArgs = ["wait", "--receipt", receiptFile, "--timeout-ms", "12000"];
			let clock = 0;
			const now = vi.spyOn(performance, "now").mockImplementation(() => clock += 1_000);
			try {
				// Advance transcript stability without waiting for the production polling interval.
				expect(await runChatCdpFixture(waitArgs, undefined, "success"))
					.toMatchObject({ state: "done", userKey: receipt.userKey, text: "Fixture reply" });
			} finally {
				now.mockRestore();
			}
			writeFileSync(receiptFile, JSON.stringify({ ...receipt, conversationPath: undefined }));
			expect(await runChatCdpFixture(waitArgs, undefined, "failure"))
				.toMatchObject({ state: "failed", reason: "turn_changed" });
			writeFileSync(receiptFile, JSON.stringify({ ...receipt, userKey: "different:user" }));
			expect(await runChatCdpFixture(waitArgs, undefined, "failure"))
				.toMatchObject({ state: "failed", reason: "turn_changed" });
			for (const [conversationPath, reason] of [
				["/c/not-a-uuid", "invalid_receipt"],
				[reachedPath.replace(/0$/, "1"), "target_changed"],
			]) {
				writeFileSync(receiptFile, JSON.stringify({ ...receipt, conversationPath }));
				expect(await runChatCdpFixture(waitArgs, undefined, "failure")).toMatchObject({ state: "failed", reason });
			}
			expect(cdp.attach).toHaveBeenCalledTimes(4);
		} else {
			expect(await runChatCdpFixture([
				"wait", "--receipt", receiptFile, "--timeout-ms", "50",
			], undefined, "failure")).toMatchObject({ state: "uncertain", reason: "wait_timeout" });
			expect(cdp.attach).toHaveBeenCalledTimes(2);
		}
		expect(directClicks).toBe(1);
		expect(events).toEqual([]);
		return;
	}
	if (insertionDelay) vi.useFakeTimers();
	const resultPromise = withChatCdpPage(
		{
			port: 9333,
			target: urlTarget && !dotsControl ? parseChatTarget(navigateNew ? "https://claude.ai/new" : url) : "current",
			tabId: dotsControl || (claude && !urlTarget) ? tab.id : undefined,
			expectedPath: guarded ? new URL(url).pathname : undefined,
			guarded,
		},
		(page) =>
			sendChat(page, prompt, {
				now: () => elapsed,
				pause: async () => {
					elapsed += 250;
				},
				timeoutMs: 500,
				trace,
			}),
	);
	let result;
	try {
		if (insertionDelay) await vi.advanceTimersByTimeAsync(insertionDelay);
		result = await resultPromise;
	} finally {
		if (insertionDelay) vi.useRealTimers();
	}
	if (insertionDelay === 60_100) {
		expect(result).toMatchObject({ state: "failed", reason: "insertion_timeout", composer_left_text: true, cleared: false });
		expect(trace.mock.calls.map(([stage]) => stage)).not.toContain("typed");
		expect(events).toEqual([]);
		expect(directClicks).toBe(0);
		expect(insertInPage).toHaveBeenCalledOnce();
		expect(composer.textContent).toBe(prompt);
		return;
	}
	if (insertionDelay) {
		expect(insertInPage).toHaveBeenCalledOnce();
		expect(trace.mock.calls.filter(([stage]) => stage === "typed")).toHaveLength(1);
	}
	if (transition === "before-click") {
		expect(result).toMatchObject({ state: "failed", reason: "target_changed" });
		expect(directClicks).toBe(0);
		expect(events).toEqual([]);
		return;
	}
	if (transition) {
		const acceptedEcho = !truncatedEcho || ["full", "collapsed"].includes(truncatedEcho);
		if (transition === "existing" && !truncatedEcho) {
			expect(result).toMatchObject({ state: "sent" });
			expect(result).not.toHaveProperty("conversationPath");
		} else {
			expect(result).toMatchObject(acceptedEcho && ["chatgpt", "claude", "intermediate"].includes(transition)
				? { state: "sent", conversationPath: reachedPath }
				: { state: "uncertain", reason: "send_unconfirmed" });
		}
		expect(directClicks).toBe(1);
		expect(events).toEqual([]);
		return;
	}
	expect(insertInPage).toHaveBeenCalledTimes(guarded ? 1 : 0);
	const blockedDots = Boolean(dotsControl && !clickExpected);
	if (blockedDots) {
		expect(result).toMatchObject({ state: "failed", reason: "send_not_ready" });
	} else if (wrongEcho || guardedCode === "changed" || (dotsEcho && dotsEcho !== "matching")) {
		expect(result).toMatchObject({ state: "uncertain", reason: "send_unconfirmed" });
	} else {
		expect(result).toMatchObject({
			state: "sent",
			userKey: dotsEcho ? "new-user" : claude ? claudeUserId : "sent",
			...(dotsEcho && { baselineAssistantKeys: ["prior-assistant"] }),
			action: clickExpected ? "click" : "enter",
			visibility,
		});
	}
	if (!blockedDots) expect(trace).toHaveBeenCalledWith("send_ready", visibility);
	expect(cdp.list).toHaveBeenCalledWith({ host: "127.0.0.1", port: 9333 });
	expect(cdp.attach).toHaveBeenCalledWith({
		host: "127.0.0.1",
		port: 9333,
		local: true,
		target: tab.webSocketDebuggerUrl,
	});
	expect(events).toEqual(clickExpected || blockedDots ? [] : ["keyDown", "keyUp"]);
	expect(directClicks).toBe(clickExpected ? 1 : 0);
	expect(close).toHaveBeenCalledOnce();
	if (navigateNew) {
		expect(navigate).toHaveBeenCalledExactlyOnceWith({ url: "https://claude.ai/new" });
	} else {
		expect(navigate).not.toHaveBeenCalled();
	}
	expect(bringToFront).not.toHaveBeenCalled();
});

test.each([
	{ scenario: "one correctly rendered line", expected: "sent", sends: 1 },
	{ scenario: "CRLF, blank lines, and one trailing break", multiline: true, expected: "sent", sends: 1 },
	{ scenario: "12,000 units remain typed", short: true, expected: "sent", sends: 1 },
	{ scenario: "wrong preview", wrongPreview: true, expected: "failed", sends: 0 },
	{ scenario: "wrong line count", wrongCount: true, expected: "failed", sends: 0 },
	{ scenario: "wrong badge count", wrongBadge: true, expected: "failed", sends: 0 },
	{ scenario: "two cards", duplicate: true, expected: "failed", sends: 0 },
	{ scenario: "missing card", missing: true, expected: "failed", sends: 0 },
	{ scenario: "paste becomes inline text", inline: true, expected: "failed", sends: 0 },
	{ scenario: "paste leaves composer text beside card", extraText: true, expected: "failed", sends: 0 },
	{ scenario: "composer occupied before paste", preexisting: true, expected: "failed", sends: 0 },
	{ scenario: "instruction changes", altered: true, expected: "failed", sends: 0 },
	{ scenario: "preview changes before typing", preTypeRace: true, expected: "failed", sends: 0 },
	{ scenario: "hidden Send at dispatch", sendAtDispatch: "hidden", expected: "uncertain", sends: 0 },
	{ scenario: "disabled Send at dispatch", sendAtDispatch: "disabled", expected: "uncertain", sends: 0 },
	{ scenario: "card vanishes at dispatch", race: true, expected: "failed", sends: 0 },
	{ scenario: "fresh keyed thumbnail confirms without a text echo", transcriptCard: "matching", multiline: true, expected: "sent", sends: 1 },
	{ scenario: "fresh keyed thumbnail can render after its row", transcriptCard: "delayed", expected: "sent", sends: 1 },
	{ scenario: "fresh keyed thumbnail with the wrong count stays uncertain", transcriptCard: "wrong", expected: "uncertain", sends: 1 },
	{ scenario: "a baseline thumbnail cannot confirm a new cardless row", transcriptCard: "stale", expected: "uncertain", sends: 1 },
	{ scenario: "a new row without a key stays uncertain", transcriptCard: "unkeyed", expected: "uncertain", sends: 1 },
	{ scenario: "streaming without a fresh human row stays uncertain", transcriptCard: "streaming", expected: "uncertain", sends: 1 },
	{ scenario: "echo lacks card", missingEcho: true, expected: "uncertain", sends: 1 },
	{ scenario: "paste diagnostic", inspect: true, expected: "inspected", sends: 0 },
	{ scenario: "paste diagnostic with a hidden disabled Send", inspect: true, hiddenDisabledSend: true, expected: "inspected", sends: 0 },
	{ scenario: "paste diagnostic with a newline-only editor", inspect: true, newline: true, expected: "inspected", sends: 0 },
	{ scenario: "long send with a newline-only editor", newline: true, expected: "sent", sends: 1 },
	{ scenario: "paste diagnostic restores browser focus", inspect: true, needsActivation: true, expected: "inspected", sends: 0 },
	{ scenario: "paste diagnostic with a hidden duplicate Send", inspect: true, duplicateSend: true, expected: "failed", sends: 0 },
	{ scenario: "paste diagnostic reports missing scope", inspect: true, missingScope: true, newline: true, expected: "failed", sends: 0 },
	{ scenario: "paste diagnostic reports failed focus", inspect: true, focusStuck: true, expected: "failed", sends: 0 },
	{ scenario: "send reports failed focus to stderr", sendCli: true, focusStuck: true, expected: "failed", sends: 0 },
	{ scenario: "paste diagnostic mismatched preview", inspect: true, wrongPreview: true, expected: "failed", sends: 0 },
])("Claude pasted attachment: $scenario", async (fixture) => {
	const { document, window } = parseHTML(readFileSync(
		new URL("../fixtures/chat-cdp/claude-composer.html", import.meta.url), "utf8",
	));
	const composer = document.querySelector<HTMLElement>('[data-testid="chat-input"]');
	const send = document.querySelector<HTMLButtonElement>('[data-testid="chat-input-send"]');
	const transcript = document.querySelector('[data-testid="pane-scroller"]');
	const scope = composer?.parentElement;
	assert(composer && send && transcript && scope);
	Object.defineProperty(document, "visibilityState", { value: "visible" });
	let activated = false;
	const bringToFront = vi.fn(async () => { activated = true; });
	composer.focus = () => {
		if (!fixture.focusStuck && (!fixture.needsActivation || activated)) {
			Object.defineProperty(document, "activeElement", { value: composer, configurable: true });
		}
	};
	if (fixture.newline) {
		composer.innerHTML = "<div><br></div>";
		Object.defineProperty(composer, "innerText", { get: () => composer.textContent || "\n" });
	}
	if (fixture.missingScope) send.remove();
	if (fixture.hiddenDisabledSend) {
		send.style.visibility = "hidden";
		send.setAttribute("disabled", "");
	}
	if (fixture.duplicateSend) {
		const duplicate = send.cloneNode() as HTMLButtonElement;
		duplicate.style.visibility = "hidden";
		document.body.append(duplicate);
	}
	if (fixture.preexisting) composer.textContent = "Existing draft";
	const instruction = "Grade the attached document exactly as instructed in it.";
	const url = fixture.inspect ? "https://claude.ai/new" : claudeUrl;
	const prompt = fixture.inspect ? "Synthetic paste evidence.\n" + "Line A.\nLine B.\n\nLine D.\n".repeat(1_250) : fixture.short ? "A".repeat(12_000) : fixture.multiline
		? "Line A.\r\nLine B.\r\n\r\nLine D.\r\n" + "X".repeat(12_000) + "\r\n"
		: "B".repeat(12_001);
	const expectedPreview = fixture.inspect ? "Synthetic paste evidence. " + "Line A. Line B. Line D. ".repeat(8) + "Line A. Line B. Line D" : fixture.multiline ? "Line A. Line B. Line D. " + "X".repeat(216) : "B".repeat(240);
	const cardLabel = fixture.inspect ? "Pasted text, 5,001 lines" : fixture.multiline ? "Pasted text, 5 lines" : "Pasted text, 1 line";
	const cards: Element[] = [];
	const row = document.createElement("div");
	row.setAttribute("data-cds", "MessageAttachments");
	row.setAttribute("data-cds-composer-attachments-row", "");
	scope.append(row);
	const edit = vi.fn();
	const remove = vi.fn((card: Element) => card.remove());
	const addCard = (root: Element) => {
		const card = document.createElement("div");
		card.setAttribute("data-testid", "file-thumbnail");
		card.setAttribute("data-cds", "MessageAttachmentsQuote");
		card.setAttribute("data-cds-attachment", "");
		card.setAttribute("data-variant", "compact");
		card.innerHTML = '<div data-cds="CardLink" role="button"></div><blockquote></blockquote><div data-cds="Badge"><bdi></bdi></div><button data-cds-attachment-remove></button><button data-fixture-edit></button>';
		const label = fixture.wrongCount ? "Pasted text, 2 lines" : cardLabel;
		card.querySelector('[data-cds="CardLink"]')!.textContent = label;
		card.querySelector("blockquote")!.textContent = fixture.wrongPreview ? "Other content" : expectedPreview;
		card.querySelector("bdi")!.textContent = fixture.wrongBadge ? "Pasted · 2 lines" : label.replace("Pasted text,", "Pasted ·");
		const removeButton = card.querySelector<HTMLButtonElement>("[data-cds-attachment-remove]")!;
		removeButton.setAttribute("aria-label", "Remove " + label);
		removeButton.click = () => remove(card);
		const editButton = card.querySelector<HTMLButtonElement>("[data-fixture-edit]")!;
		editButton.setAttribute("aria-label", "Edit " + label);
		editButton.click = edit;
		root.append(card);
		return card;
	};
	class FixtureClipboard extends Map<string, string> {
		setData(format: string, value: string) { this.set(format, value); }
		getData(format: string) { return this.get(format); }
	}
	const paste = vi.fn((event: Event) => {
		const clipboard = (event as ClipboardEvent).clipboardData;
		expect(clipboard?.getData("text/plain")).toBe(prompt);
		if (fixture.inline || fixture.extraText) composer.textContent = prompt;
		if (fixture.inline || fixture.missing) return;
		cards.push(addCard(row));
		if (fixture.duplicate) cards.push(addCard(row));
	});
	composer.addEventListener("paste", paste);
	const type = vi.fn(async ({ text }: { text: string }) => {
		composer.textContent = fixture.altered ? "Different instruction" : text;
		send.removeAttribute("disabled");
	});
	const addTranscriptThumbnail = (parent: Element, label: string) => {
		const thumbnail = document.createElement("div");
		thumbnail.setAttribute("data-testid", "file-thumbnail");
		thumbnail.textContent = label;
		parent.append(thumbnail);
	};
	const matchingBadge = cardLabel.replace("Pasted text,", "Pasted ·");
	if (fixture.transcriptCard === "stale") {
		transcript.innerHTML = `<article data-transcript-row="true" data-perf-row="human" data-of="${claudeUserId}"></article>`;
		addTranscriptThumbnail(transcript.querySelector("article")!, matchingBadge);
	}
	let delayedHuman: Element | undefined;
	const sendClick = vi.fn(() => {
		if (fixture.transcriptCard === "streaming") {
			transcript.innerHTML = '<article data-transcript-row="true" data-perf-row="assistant" data-of="assistant" data-perf-row-streaming="true"><div data-testid="assistant-message" data-is-streaming="true"></div></article>';
		} else if (fixture.transcriptCard === "stale") {
			transcript.insertAdjacentHTML("beforeend", '<article data-transcript-row="true" data-perf-row="human" data-of="new-human"></article>');
		} else {
			const key = fixture.transcriptCard === "unkeyed" ? "" : `data-of="${claudeUserId}"`;
			transcript.innerHTML = `<article data-transcript-row="true" data-perf-row="human" ${key}></article>`;
			const human = transcript.querySelector("article")!;
			if (!fixture.transcriptCard) {
				const echo = document.createElement("div");
				echo.setAttribute("data-testid", "user-message");
				echo.textContent = composer.textContent;
				human.append(echo);
				if (!fixture.short && !fixture.missingEcho) addCard(human);
			} else if (fixture.transcriptCard === "delayed") {
				delayedHuman = human;
			} else {
				addTranscriptThumbnail(human, fixture.transcriptCard === "wrong" ? "Pasted · 2 lines" : matchingBadge);
			}
		}
		composer.textContent = "";
		for (const card of cards) card.remove();
	});
	send.click = sendClick;
	const upload = vi.fn();
	cdp.list.mockResolvedValue([{ ...tab, url }]);
	cdp.attach.mockResolvedValue({
		close: vi.fn().mockResolvedValue(undefined),
		Page: { bringToFront, captureScreenshot: vi.fn().mockRejectedValue(new Error("Synthetic fixture")) },
		DOM: { setFileInputFiles: upload },
		Runtime: {
			evaluate: async ({ expression }: { expression: string }) => {
				if (expression.includes("Send evidence changed")) {
					if (fixture.race) cards[0]?.remove();
					if (fixture.sendAtDispatch === "hidden") send.style.visibility = "hidden";
					if (fixture.sendAtDispatch === "disabled") send.setAttribute("disabled", "");
				}
				if (fixture.preTypeRace && expression.includes("Paste evidence changed before typing")) {
					const preview = cards[0]?.querySelector("blockquote");
					assert(preview);
					preview.textContent = "Changed preview";
				}
				for (const node of document.querySelectorAll("*")) {
					Object.defineProperty(node, "getBoundingClientRect", { configurable: true, value: () => ({ width: 10, height: 10 }) });
				}
				const value = runInNewContext(expression, {
					document, window, location: new URL(url), performance: { timeOrigin: 123 },
					Element: window.Element, InputEvent: window.Event, DataTransfer: FixtureClipboard,
					ClipboardEvent: class extends window.Event {
						clipboardData: FixtureClipboard;
						constructor(event: string, init: EventInit & { clipboardData: FixtureClipboard }) {
							super(event, init);
							this.clipboardData = init.clipboardData;
						}
					},
					getComputedStyle: (node: HTMLElement) => ({ visibility: node.style.visibility || "visible", display: "block" }),
				});
				return { result: { value } };
			},
		},
		Input: { insertText: type },
	});
	const scopeMissing = fixture.missingScope || fixture.duplicateSend;
	const failedGuard = {
		reason: scopeMissing ? "composer_scope_missing" : "editor_focus_unconfirmed",
		predicates: {
			composer_length: fixture.newline ? 1 : 0, scope_present: !scopeMissing,
			composer_empty: true, busy: false, editor_focused: false, editor_present: true,
			attachment_count: 0, document_matches: true, route_matches: true,
			user_count_matches: true, user_keys_match: true,
		},
	};
	if (fixture.sendCli) {
		const directory = mkdtempSync(join(tmpdir(), "chat-cdp-paste-fixture-"));
		try {
			const promptPath = join(directory, "prompt.txt");
			writeFileSync(promptPath, prompt);
			const diagnosis = { reason: "attachment_unconfirmed", paste_guard: failedGuard };
			expect(await runChatCdpFixture(["send", "--provider", "claude", "--tab", tab.id, "--port", "9333", "--prompt-file", promptPath], diagnosis))
				.toMatchObject({ state: "failed", ...diagnosis });
			expect(paste).not.toHaveBeenCalled();
			expect(type).not.toHaveBeenCalled();
			expect(sendClick).not.toHaveBeenCalled();
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
		return;
	}
	if (fixture.inspect) {
		const result = await runChatCdpFixture(["inspect-attachment", "--provider", "claude", "--tab", tab.id, "--port", "9333"]);
		if (fixture.focusStuck || scopeMissing) {
			expect(result).toMatchObject({ state: "failed", reason: "attachment_unconfirmed", cleared: false, card: null, paste_guard: failedGuard });
			expect(bringToFront).toHaveBeenCalledTimes(fixture.focusStuck ? 1 : 0);
			expect(paste).not.toHaveBeenCalled();
			expect(sendClick).not.toHaveBeenCalled();
			return;
		}
		expect(bringToFront).toHaveBeenCalledTimes(fixture.needsActivation ? 1 : 0);
		expect(result).toMatchObject({
			state: fixture.expected, cleared: true,
			...(fixture.wrongPreview && { reason: "attachment_unconfirmed" }),
			card: {
				...(fixture.wrongPreview
					? { label: "[redacted]", preview: "[redacted]", lineCountText: null }
					: { label: cardLabel, preview: expectedPreview, lineCountText: "Pasted · 5,001 lines" }),
				nodes: expect.arrayContaining([expect.objectContaining({ tag: "blockquote", text: "[redacted]" })]),
			},
		});
		expect(JSON.stringify(result)).not.toContain("Other content");
		expect(paste).toHaveBeenCalledOnce();
		expect(remove).toHaveBeenCalledOnce();
		expect(row.children).toHaveLength(0);
		expect(composer.textContent).toBe("");
		expect(upload).not.toHaveBeenCalled();
		expect(type).not.toHaveBeenCalled();
		expect(edit).not.toHaveBeenCalled();
		expect(sendClick).not.toHaveBeenCalled();
		return;
	}
	let elapsed = 0;
	const timing = { now: () => elapsed, pause: async () => {
		elapsed += 1_000;
		if (delayedHuman) {
			addTranscriptThumbnail(delayedHuman, matchingBadge);
			delayedHuman = undefined;
		}
	}, timeoutMs: 1_000 };
	const result = await withChatCdpPage({ port: 9333, target: "current", tabId: tab.id }, async page => {
		const receipt = await sendChat(page, prompt, timing);
		if (receipt.state === "sent" && !fixture.short) {
			expect(receipt).toMatchObject({ userText: instruction, attachmentPasteHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
			expect(JSON.stringify(receipt)).not.toContain(expectedPreview);
			if (fixture.transcriptCard === "matching") {
				send.setAttribute("disabled", "");
				const reply = document.createElement("article");
				reply.setAttribute("data-transcript-row", "true");
				reply.setAttribute("data-perf-row", "assistant");
				reply.setAttribute("data-of", "synthetic-reply");
				reply.innerHTML = '<div data-testid="assistant-message" data-is-streaming="false"><div data-cds="Prose">Synthetic reply.</div></div>';
				transcript.append(reply);
				expect(receipt).toMatchObject({ userKey: claudeUserId, attachmentPasteLines: 5 });
				expect(await waitChat(page, receipt, { ...timing, timeoutMs: 3_000, stableMs: 1_000 }))
					.toMatchObject({ state: "done", userKey: claudeUserId, assistantKey: "synthetic-reply", text: "Synthetic reply." });
			}
			transcript.querySelector('[data-testid="file-thumbnail"]')?.remove();
			expect(await waitChat(page, receipt, timing)).toMatchObject({ state: "failed", reason: "turn_changed" });
		}
		return receipt;
	});
	expect(result).toMatchObject({
		state: fixture.expected,
		...(fixture.expected === "failed" && { reason: "attachment_unconfirmed" }),
		...(fixture.expected === "uncertain" && { reason: "send_unconfirmed" }),
	});
	expect(paste).toHaveBeenCalledTimes(fixture.short || fixture.preexisting ? 0 : 1);
	expect(upload).not.toHaveBeenCalled();
	expect(edit).not.toHaveBeenCalled();
	expect(sendClick).toHaveBeenCalledTimes(fixture.sends);
	expect(row.children).toHaveLength(fixture.sendAtDispatch ? 1 : 0);
	if (fixture.preexisting) {
		expect(composer.textContent).toBe("Existing draft");
		expect(result).toMatchObject({
			paste_guard: { reason: "composer_not_empty", predicates: { composer_length: 14, composer_empty: false } },
		});
	}
	if (fixture.preTypeRace) expect(type).not.toHaveBeenCalled();
	if (fixture.inline || fixture.extraText) expect(composer.textContent).toBe("");
	if (fixture.expected === "sent") expect(type).toHaveBeenCalledExactlyOnceWith({ text: fixture.short ? prompt : instruction });
});

test.each([
	{ scenario: "inspect-menu lists normalized controls only", level: "current", inspect: true, expected: "inspected" },
	{ scenario: "missing model button identifies its stage", level: "current", model: "fable-5.2", step: "button", moves: [], expected: "model_unavailable" },
	{ scenario: "model menu never opens", level: "current", model: "fable-5.2", step: "menu_open", moves: [15], expected: "model_unavailable" },
	{ scenario: "More models never opens", level: "current", model: "fable-5.2", step: "more", moves: [15, 65, 15], expected: "model_unavailable" },
	{ scenario: "absent model refuses before typing", level: "current", model: "fable-5.2", absent: true, step: "item", expected: "model_unavailable" },
	{ scenario: "disabled model refuses before typing", level: "current", model: "fable-5.2", disabled: true, step: "item", expected: "model_unavailable" },
	{ scenario: "delayed Fable menu opens by hover", level: "current", model: "fable-5.2", delayed: true, label: "Fable 5.2 · Medium", expected: "sent" },
	{ scenario: "Fable selected before High, with reopen proof", level: "heavy", model: "fable-5.2", background: true, label: "Fable 5.2 · High", moves: [15, 65, 75, 15, 15, 15, 55], expected: "sent" },
	{ scenario: "exact legacy name is selectable", level: "current", model: "Opus 4.8", label: "Opus 4.8 · Medium", moves: [15, 65, 115, 15, 15], expected: "sent" },
	{ scenario: "Fable already selected uses no model mouse input", level: "current", model: "fable-5.2", preselected: true, label: "Fable 5.2 Medium", moves: [], expected: "sent" },
	{ scenario: "failed reopen proof closes the model menu", level: "current", model: "fable-5.2", unchecked: true, moves: [15, 65, 75, 15, 15], expected: "model_unconfirmed" },
	{ scenario: "Opus already selected", level: "current", model: "opus-5.5", label: "Opus 5.5 Medium", moves: [], expected: "sent" },
	{ scenario: "Sonnet retained by default", level: "current", model: "sonnet-5.5", label: "Sonnet 5.5 · Medium", moves: [15, 65, 95, 15, 15], expected: "sent" },
	{ scenario: "Haiku restores prior model only on request", level: "current", model: "haiku-5.5", restore: true, label: "Haiku 5.5 · Medium", moves: [15, 65, 105, 15, 15, 15, 65, 85, 15, 15], expected: "sent" },
	{ scenario: "activates the selected tab without menu options", level: "current", background: true, label: "Opus 5.5 Medium", moves: [], expected: "sent" },
	{ scenario: "verified High", level: "heavy", expected: "sent" },
	{ scenario: "echo omits the prompt file terminal newline", level: "heavy", newline: true, expected: "sent" },
	{ scenario: "selection changes before dispatch", level: "heavy", reset: true, expected: "effort_unconfirmed" },
	{ scenario: "Max rejected before opening the menu", level: "max", expected: "effort_unavailable" },
] as const)("Claude effort: $scenario", async (fixture) => {
	const html = (name: string) =>
		readFileSync(new URL(`../fixtures/chat-cdp/${name}.html`, import.meta.url), "utf8");
	const { document, window } = parseHTML(html("claude-composer") + html("claude-effort"));
	const button = document.querySelector('button[aria-label^="Model:"]')!;
	const composer = document.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
	const send = document.querySelector<HTMLButtonElement>('[data-testid="chat-input-send"]')!;
	const transcript = document.querySelector('[data-testid="pane-scroller"]')!;
	const [menu, moreModels, options] = document.querySelectorAll('[role="menu"]');
	if ("step" in fixture && fixture.step === "button") button.removeAttribute("aria-label");
	const moreItem = menu.querySelector('[aria-controls="more-models"]')!;
	const effortItem = menu.querySelector('[role="menuitem"]')!;
	const high = options.querySelector('[role="menuitemradio"]:nth-child(3)')!;
	const [fable, sonnet, haiku, legacy] = moreModels.querySelectorAll('[role="menuitemradio"]');
	const radios = [fable, menu.querySelector('[role="menuitemradio"]')!, sonnet, haiku, legacy];
	if ("absent" in fixture) radios[0].remove();
	if ("disabled" in fixture) radios[0].setAttribute("aria-disabled", "true");
	let model = "Opus 5.5";
	let typedLabel: string | null = null;
	let typedInForeground = false;
	let topOpenAt = Infinity;
	let moreOpenAt = Infinity;
	let itemHoveredAt = Infinity;
	let foreground = !("background" in fixture);
	Object.defineProperty(document, "visibilityState", { get: () => foreground ? "visible" : "hidden" });
	const bringToFront = vi.fn(async () => { foreground = true; });
	composer.focus = () => Object.defineProperty(document, "activeElement", { value: composer, configurable: true });
	const setLabel = (value: string) => {
		const separator = model === "Opus 5.5" || "preselected" in fixture ? " " : " · ";
		button.textContent = model + separator + value;
		button.setAttribute("aria-label", "Model: " + button.textContent);
	};
	const select = (selected: Element) => {
		const old = menu.querySelector('[role="menuitemradio"]')!;
		const firstLine = (node: Element) => (node.firstElementChild?.textContent ?? node.textContent!).split("\n")[0];
		const label = firstLine(selected);
		model = label.replace(/[\uE000-\uF8FF\u200B-\u200D\uFEFF]/g, "").trim();
		old.textContent = firstLine(old);
		moreModels.append(old);
		menu.prepend(selected);
		selected.replaceChildren(...[label, "For your toughest challenges", "\ue02a"].map(text => {
			const line = document.createElement("div");
			line.textContent = text;
			return line;
		}));
		for (const radio of radios) {
			radio.setAttribute("aria-checked", String(radio === selected && !("unchecked" in fixture)));
		}
		setLabel("Medium");
	};
	if ("preselected" in fixture) select(fable);
	const submit = vi.fn(() => {
		composer.textContent = "";
		transcript.innerHTML = html("claude-effort-echo");
	});
	send.click = submit;
	const mouse = vi.fn(async ({ type, x }: { type: string; x: number }) => {
		if (!foreground) return;
		if (type === "mouseReleased" && x === 15) {
			if ("step" in fixture && fixture.step === "menu_open") return;
			if ("delayed" in fixture && menu.hasAttribute("hidden")) {
				topOpenAt = performance.now() + 700;
			} else {
				menu.toggleAttribute("hidden");
			}
			moreModels.setAttribute("hidden", "");
			moreOpenAt = Infinity;
		}
		if (type === "mouseMoved" && x === 65 && "delayed" in fixture) moreOpenAt = performance.now() + 900;
		if (type === "mouseReleased" && x === 65 && !("delayed" in fixture)) {
			if (!("step" in fixture) || fixture.step !== "more") moreModels.removeAttribute("hidden");
		}
		if (type === "mouseMoved" && x === 75) itemHoveredAt = performance.now();
		if (type === "mouseReleased" && x >= 75) {
			if ("delayed" in fixture) expect(performance.now() - itemHoveredAt).toBeGreaterThanOrEqual(70);
			const selected = radios[(x - 75) / 10];
			expect(selected.closest("[hidden]")).toBeNull();
			expect(selected.getAttribute("aria-disabled")).not.toBe("true");
			select(selected);
			menu.setAttribute("hidden", "");
			moreModels.setAttribute("hidden", "");
		}
		if (type === "mouseMoved" && x === 35) {
			if ("model" in fixture) expect(model).toBe("Fable 5.2");
			options.removeAttribute("hidden");
		}
		if (type === "mouseReleased" && x === 55) {
			setLabel("High");
			menu.setAttribute("hidden", "");
			options.setAttribute("hidden", "");
		}
	});
	const location = new URL(claudeUrl);
	const selectedTab = { ...tab, url: claudeUrl };
	const otherTab = { ...selectedTab, id: "other", webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/other" };
	cdp.list.mockResolvedValue("background" in fixture ? [otherTab, selectedTab] : [selectedTab]);
	cdp.attach.mockResolvedValue({
		Page: { bringToFront },
		close: vi.fn().mockResolvedValue(undefined),
		Runtime: {
			evaluate: async ({ expression }: { expression: string }) => {
				if (performance.now() >= topOpenAt) {
					menu.removeAttribute("hidden");
					topOpenAt = Infinity;
				}
				if (performance.now() >= moreOpenAt) {
					moreModels.removeAttribute("hidden");
					moreOpenAt = Infinity;
				}
				for (const node of document.querySelectorAll("*")) {
					Object.defineProperty(node, "getBoundingClientRect", {
						configurable: true,
						value: () => ({ width: 10, height: 10, top: 0,
							left: node === button ? 10 : node === effortItem ? 30 : node === high ? 50 : node === moreItem ? 60 :
								radios.includes(node) ? 70 + radios.indexOf(node) * 10 : 0 }),
					});
				}
				return { result: { value: runInNewContext(expression, {
					document, window, location, performance: { timeOrigin: 123 }, Element: window.Element,
					EventTarget: window.EventTarget, InputEvent: window.Event,
					getComputedStyle: () => ({ visibility: "visible", display: "block" }),
				}) } };
			},
		},
		Input: {
			dispatchMouseEvent: mouse,
			insertText: async ({ text }: { text: string }) => {
				typedLabel = button.textContent;
				typedInForeground = foreground;
				composer.replaceChildren(...text.split("\n").map(line => {
					const paragraph = document.createElement("p");
					paragraph.textContent = line;
					return paragraph;
				}));
				send.removeAttribute("disabled");
				if ("reset" in fixture) setLabel("Medium");
			},
			dispatchKeyEvent: () => { throw Error("Claude effort and Send use mouse actions"); },
		},
	});
	if ("inspect" in fixture) {
		transcript.textContent = "Private chat text";
		const originalArgv = process.argv;
		const originalExitCode = process.exitCode;
		const output = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			vi.resetModules();
			process.argv = ["node", "chat-cdp", "inspect-menu", "--provider=claude", "--tab=" + tab.id];
			await import("../../bin/chat-cdp.js");
			expect(JSON.parse(output.mock.calls[0][0])).toEqual({
				items: [
					{ role: "menuitemradio", text: "Opus 5.5" },
					{ role: "menuitem", text: "Effort High" },
					{ role: "menuitem", text: "More models" },
					{ role: "menuitemradio", text: "Fable 5.2" },
					{ role: "menuitemradio", text: "Sonnet 5.5" },
					{ role: "menuitemradio", text: "Haiku 5.5" },
					{ role: "menuitemradio", text: "Opus 4.8" },
				],
			});
			expect(typedLabel).toBeNull();
			expect(submit).not.toHaveBeenCalled();
			expect(menu.hasAttribute("hidden") && moreModels.hasAttribute("hidden")).toBe(true);
			expect(mouse.mock.calls.filter(([event]) => event.type === "mouseReleased").map(([event]) => event.x))
				.toEqual([15, 65, 15]);
		} finally {
			process.argv = originalArgv;
			process.exitCode = originalExitCode;
			output.mockRestore();
		}
		return;
	}
	const runFixture = async () => {
		if ("background" in fixture) {
			const dir = mkdtempSync(join(tmpdir(), "chat-cdp-prompt-"));
			try {
				const promptFile = join(dir, "prompt.txt");
				writeFileSync(promptFile, "Reply OK");
				return await runChatCdpFixture([
					"send", "--tab", tab.id, "--prompt-file", promptFile,
					...(fixture.model !== undefined ? ["--model", fixture.model, "--effort", fixture.level, "--no-effort-restore"] : []),
				]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
		return withChatCdpPage({ port: 9333, target: new URL(claudeUrl) }, page =>
			sendChat(page, "newline" in fixture ? "Reply OK\n" : "Reply OK", {
				now: () => performance.now(), timeoutMs: 150, pause: async () => {},
				effort: fixture.level, effortRestore: false,
				model: fixture.model, modelRestore: "restore" in fixture,
			}));
	};
	const result = await runFixture();
	if ("background" in fixture) {
		expect(cdp.attach).toHaveBeenCalledExactlyOnceWith({
			host: "127.0.0.1", port: 9333, local: true, target: selectedTab.webSocketDebuggerUrl,
		});
		expect(bringToFront).toHaveBeenCalledOnce();
		expect(typedInForeground).toBe(true);
		if ("model" in fixture) {
			expect(bringToFront.mock.invocationCallOrder[0]).toBeLessThan(mouse.mock.invocationCallOrder[0]);
		}
	}
	if (fixture.expected === "sent") {
		expect(result, JSON.stringify(result)).toMatchObject({ state: "sent" });
		expect(submit).toHaveBeenCalledOnce();
		expect(typedLabel).toBe("label" in fixture ? fixture.label : "Opus 5.5 High");
		if ("restore" in fixture) {
			expect(button.textContent).toBe("Opus 5.5 Medium");
			expect(result).toHaveProperty("model_restored", true);
		} else {
			expect(button.textContent).toBe(typedLabel);
			expect(result).not.toHaveProperty("model_restored");
		}
	} else {
		expect(result).toMatchObject({ state: "failed", reason: fixture.expected });
		expect(submit).not.toHaveBeenCalled();
		if ("step" in fixture) {
			expect(result).toHaveProperty("model_step", fixture.step);
			expect(typedLabel).toBeNull();
		}
	}
	expect(menu.hasAttribute("hidden") && moreModels.hasAttribute("hidden")).toBe(true);
	if ("preselected" in fixture) expect(mouse).not.toHaveBeenCalled();
	if ("delayed" in fixture) return;
	expect(mouse.mock.calls.filter(([event]) => event.type === "mouseReleased").map(([event]) => event.x))
		.toEqual("moves" in fixture ? fixture.moves : fixture.level === "max" ? [] : "model" in fixture ? [15, 65, 15] : [15, 55]);
});

test("port configuration and GPT target input are constrained", () => {
	vi.stubEnv("CHAT_CDP_PORT", "9433");
	try {
		expect(parseChatCdpPort("9433")).toBe(9433);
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

test("send help explains session selection and port overrides", () => {
	const result = spawnSync(process.execPath, ["--import", "tsx", "bin/chat-cdp.ts", "send", "--help"], {
		encoding: "utf8",
	});
	expect(result.status).toBe(0);
	const help = result.stdout.replace(/\s+/g, " ");
	expect(help).toContain("--port <number>");
	expect(help).toContain("then CHAT_CDP_PORT, otherwise Agent Browser inventory for CHAT_CDP_SESSION, default chromiumq-2");
	expect(help).not.toContain("9333");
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

test("the CLI requests a full tab ID when given only a prefix", async () => {
	const fullId = "123456789abcdef0";
	cdp.list.mockResolvedValue([{ ...tab, id: fullId }]);
	const originalArgv = process.argv;
	const originalExitCode = process.exitCode;
	const output = vi.spyOn(console, "log").mockImplementation(() => {});
	try {
		vi.resetModules();
		process.argv = ["node", "chat-cdp", "inspect", "--tab", fullId.slice(0, 8)];
		await import("../../bin/chat-cdp.js");
		expect(process.exitCode).toBe(1);
		expect(JSON.parse(output.mock.calls[0][0])).toMatchObject({
			reason: "target_not_found",
			message: expect.stringContaining("full CDP page ID"),
		});
		expect(cdp.attach).not.toHaveBeenCalled();
	} finally {
		process.argv = originalArgv;
		process.exitCode = originalExitCode;
		output.mockRestore();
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
		expected: {
		state: "failed", reason: "cursor_unavailable",
		predicates: {
			visibility_state: "visible", composer_present: true, target_ready: true,
			composer_empty: true, cursor_present: false,
		},
	},
		status: 1,
	},
	{
		since: "10000000-0000-4000-8000-000000000001",
		expected: {
			turns: [{
				id: "20000000-0000-4000-8000-000000000002",
				role: "assistant", text: "Second answer", complete: true,
			}],
			cursor: "20000000-0000-4000-8000-000000000002",
		},
		status: undefined,
		hiddenGo: true,
	},
])("turns CLI attaches only to the explicit tab for --since $since", async ({
	since,
	expected,
	status,
	hiddenGo,
}) => {
	const url = hiddenGo ? goUrl.href :
		"https://chatgpt.com/dots/0123456789abcdef0123456789abcdef~fedcba9876543210fedcba9876543210";
	const fixture = hiddenGo ? "superhuman-two-exchanges" : "derpy-turns";
	const { document } = parseHTML(
		readFileSync(new URL(`../fixtures/chat-cdp/${fixture}.html`, import.meta.url), "utf8"),
	);
	const pendingReply = hiddenGo ? document.querySelector('[data-message-id="20000000-0000-4000-8000-000000000002"]') : null;
	if (hiddenGo) {
		assert(pendingReply);
		pendingReply.setAttribute("data-message-state", "thinking");
		Object.defineProperty(document, "visibilityState", { value: "hidden" });
	}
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
				innerWidth: 1440,
				getComputedStyle: () => ({ visibility: "visible", display: "block" }),
			}),
		},
	}));
	const navigate = vi.fn();
	const frameTimes: number[] = [];
	const captureScreenshot = vi.fn(async (_params: unknown) => {
		frameTimes.push(performance.now());
		pendingReply?.setAttribute("data-message-state", "final");
		return { data: "fixture-frame-bytes" };
	});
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
	const trace = vi.spyOn(console, "error").mockImplementation(() => {});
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
			...(hiddenGo ? ["--trace"] : []),
		];
		process.exitCode = undefined;
		if (hiddenGo) {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
			const started = performance.now();
			const command = import("../../bin/chat-cdp.js");
			try {
				await vi.waitFor(() => expect(evaluate).toHaveBeenCalledTimes(2));
				await vi.advanceTimersByTimeAsync(4500);
				expect(performance.now() - started).toBeLessThan(5000);
				expect(output).toHaveBeenCalledExactlyOnceWith(JSON.stringify(expected));
			} finally {
				await vi.runAllTimersAsync();
				await command;
			}
		} else {
			await import("../../bin/chat-cdp.js");
		}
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
		if (hiddenGo) {
			expect(frameTimes.length).toBeGreaterThan(0);
			expect(frameTimes[0]).toBeGreaterThanOrEqual(1000);
			for (const [index, timestamp] of frameTimes.entries()) {
				if (index > 0) expect(timestamp - frameTimes[index - 1]).toBe(1000);
				expect(captureScreenshot).toHaveBeenNthCalledWith(index + 1, {
					format: "jpeg", quality: 1, fromSurface: true,
				});
			}
			expect(trace.mock.calls.map(([line]) => JSON.parse(line)).filter(({ stage }) => stage)).toEqual(
				frameTimes.map((_, index) => ({
					stage: "frame_forced", timestamp: expect.any(String), count: index + 1,
				})),
			);
		} else {
			expect(captureScreenshot).not.toHaveBeenCalled();
		}
		expect(insertText).not.toHaveBeenCalled();
		expect(dispatchKeyEvent).not.toHaveBeenCalled();
	} finally {
		if (hiddenGo) vi.useRealTimers();
		process.argv = originalArgv;
		process.exitCode = originalExitCode;
		output.mockRestore();
		trace.mockRestore();
	}
});

test.each([
	{ scenario: "healthy viewport", before: 1440, after: 1440, rejects: false },
	{ scenario: "newly collapsed viewport", before: 1440, after: 1, rejects: true },
	{ scenario: "already collapsed viewport", before: 1, after: 1, rejects: false },
])("forceFrame checks width before and after capture ($scenario)", async ({ before, after, rejects }) => {
	let innerWidth = before;
	const observedWidths: number[] = [];
	const captureScreenshot = vi.fn(async () => {
		innerWidth = after;
		return { data: "fixture-frame-bytes" };
	});
	const evaluate = vi.fn(async ({ expression }: { expression: string }) => {
		const value = runInNewContext(expression, {
			document: {},
			innerWidth,
			location: new URL(tab.url),
			performance: { timeOrigin: 123 },
		});
		if (typeof value === "number") observedWidths.push(value);
		return { result: { value } };
	});
	cdp.attach.mockResolvedValue({
		close: vi.fn().mockResolvedValue(undefined),
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Runtime: { evaluate },
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Page: { captureScreenshot },
	});

	await withChatCdpPage({ port: 9333, target: "current" }, async (page) => {
		const frame = page.forceFrame!(new AbortController().signal);
		if (rejects) {
			await expect(frame).rejects.toMatchObject({ reason: "viewport_collapsed" });
		} else {
			await expect(frame).resolves.toBeUndefined();
		}
	});
	expect(observedWidths).toEqual([before, after]);
	expect(captureScreenshot).toHaveBeenCalledOnce();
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

test("Claude targets accept only the official new and UUID chat routes", async () => {
	expect(parseChatTarget("https://claude.ai/new")).toEqual(new URL("https://claude.ai/new"));
	expect(parseChatTarget(claudeUrl + "?source=fixture")).toEqual(new URL(claudeUrl));
	for (const url of [
		"https://claude.ai.example/new",
		"https://claude.ai/chat/not-a-uuid",
		"https://claude.ai/settings",
		"https://name@claude.ai/new",
	]) {
		expect(() => parseChatTarget(url)).toThrow();
	}
	await expect(withChatCdpPage({
		port: 9333, target: parseChatTarget(claudeUrl), provider: "chatgpt",
	}, vi.fn())).rejects.toThrow(/does not match/);
	expect(cdp.list).not.toHaveBeenCalled();
});

const goRoot = "https://go.superhuman.com/";
const goPath = "/tasks/30000000-0000-4000-8000-000000000003";
const goUrl = new URL(goPath, goRoot);

test("Superhuman targets accept the root and exact task routes only", () => {
	for (const target of [goUrl.href, goPath]) expect(parseChatTarget(target)).toEqual(goUrl);
	expect(parseChatTarget(goRoot)).toEqual(new URL(goRoot));
	for (const target of [
		"https://go.superhuman.com.example/",
		"https://go.superhuman.com/tasks/invalid",
		"https://go.superhuman.com/settings",
		"https://name@go.superhuman.com/",
	]) expect(() => parseChatTarget(target)).toThrow();
});

async function goFixtureCli(action: "send" | "wait", content: string) {
	const dir = mkdtempSync(join(tmpdir(), "chat-cdp-go-test-"));
	const file = join(dir, "input");
	const argv = process.argv;
	const exitCode = process.exitCode;
	const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
	const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		writeFileSync(file, content);
		vi.resetModules();
		process.exitCode = undefined;
		process.argv = ["node", "chat-cdp", action, ...(action === "send"
			? ["--trace", "--provider", "superhuman", "--target", "current", "--prompt-file", file]
			: ["--trace", "--receipt", file])];
		await import("../../bin/chat-cdp.js");
		expect(stdout).toHaveBeenCalledOnce();
		return {
			verdict: JSON.parse(stdout.mock.calls[0][0]),
			trace: stderr.mock.calls.map(([line]) => JSON.parse(line)).filter(({ stage }) => stage),
		};
	} finally {
		process.argv = argv;
		process.exitCode = exitCode;
		stdout.mockRestore();
		stderr.mockRestore();
		rmSync(dir, { recursive: true, force: true });
	}
}

test.each(["new", "current", "task", "delayed", "uncertain", "framed"] as const)(
	"Superhuman uses native textarea input and only clicks Send on the %s target",
	async (target) => {
		const existing = target !== "new" && target !== "task";
		let location = existing ? goUrl : new URL(goRoot);
		cdp.list.mockResolvedValue([{ ...tab, id: "other" }, { ...tab, url: location.href }]);
		const { document, window } = parseHTML(
			readFileSync(new URL("../fixtures/chat-cdp/superhuman-two-exchanges.html", import.meta.url), "utf8"),
		);
		Object.defineProperty(document, "URL", { get: () => location.href });
		const composer = document.querySelector<HTMLTextAreaElement>("textarea");
		const send = document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
		const thread = document.querySelector('[data-testid="chat-messages"]');
		assert(composer && send && thread);
		if (target === "new") thread.innerHTML = "";
		if (existing) {
			thread.querySelector('[data-message-id="20000000-0000-4000-8000-000000000002"]')?.remove();
			thread.querySelectorAll('[data-testid="UserChatMessage"]')[1]?.remove();
			Object.defineProperty(document, "visibilityState", { value: "hidden" });
		}
		const visibleRect = () => ({ width: 10, height: 10 });
		for (const node of document.querySelectorAll("*")) {
			Object.defineProperty(node, "getBoundingClientRect", { value: visibleRect });
		}
		const clicks: string[] = [];
		for (const button of document.querySelectorAll("button")) {
			button.click = () => { clicks.push(button.getAttribute("aria-label") ?? ""); };
		}
		const inputs: string[] = [];
		composer.addEventListener("input", () => {
			inputs.push(composer.value);
			send.removeAttribute("disabled");
		});
		let appendLateEcho: (() => void) | undefined;
		send.click = () => {
			clicks.push("Send message");
			location = goUrl;
			composer.value = "";
			send.setAttribute("disabled", "");
			const user = document.createElement("div");
			user.setAttribute("data-testid", "UserChatMessage");
			user.textContent = existing ? "  Fixture\n   prompt  " : "Fixture prompt";
			Object.defineProperty(user, "getBoundingClientRect", { value: visibleRect });
			if (existing) {
				const appendEcho = () => {
					thread.innerHTML += `<div data-testid="UserChatMessage"><span>${user.textContent}</span></div>
					<div data-testid="AssistantChatMessage" data-message-id="20000000-0000-4000-8000-000000000002"
						data-message-state="final"><p>Second answer<time datetime="2026-12-08T22:00:00Z">Just now</time></p>
						<div><button aria-label="Copy">Copy</button><button aria-label="Good response">Good response</button></div></div>`;
					for (const node of thread.querySelectorAll("*")) {
						const echo = node === thread.querySelectorAll('[data-testid="UserChatMessage"]')[1];
						Object.defineProperty(node, "getBoundingClientRect", {
							value: echo ? () => ({ width: 0, height: 0 }) : visibleRect,
						});
					}
				};
				if (target !== "current") appendLateEcho = appendEcho;
				else appendEcho();
			} else {
				thread.append(user);
			}
		};
		const pageTimer = vi.fn(() => 1);
		const animationFrame = vi.fn(() => 1);
		let timeOrigin = 123;
		const navigate = vi.fn(async ({ url }: { url: string }) => {
			location = new URL(url);
			timeOrigin++;
			return { loaderId: "fixture-navigation" };
		});
		const key = vi.fn();
		const insert = vi.fn();
		let frameReply: Element | null = null;
		const screenshot = vi.fn(async (params: unknown) => {
			expect(params).toEqual({ format: "jpeg", quality: 1, fromSurface: true });
			if (target === "framed" && appendLateEcho) {
				appendLateEcho();
				appendLateEcho = undefined;
				frameReply = thread.querySelector('[data-message-id="20000000-0000-4000-8000-000000000002"]');
				assert(frameReply);
				frameReply.remove();
			} else if (frameReply) {
				thread.append(frameReply);
				frameReply = null;
			}
			return { data: "fixture-frame-bytes" };
		});
		cdp.attach.mockResolvedValue({
			close: vi.fn().mockResolvedValue(undefined),
			Page: { navigate, captureScreenshot: screenshot },
			Runtime: {
				evaluate: async ({ expression, awaitPromise }: { expression: string; awaitPromise: boolean }) => {
					expect(awaitPromise).toBe(false);
					return {
						result: {
							value: runInNewContext(expression, {
								document,
								location,
								performance: { timeOrigin },
								innerWidth: 1440,
								getComputedStyle: () => ({ visibility: "visible", display: "block" }),
								HTMLTextAreaElement: window.HTMLTextAreaElement,
								InputEvent: window.Event,
								setTimeout: pageTimer,
								requestAnimationFrame: animationFrame,
							}),
						},
					};
				},
			},
			Input: { insertText: insert, dispatchKeyEvent: key },
		});
		if (target === "current") {
			const sendClock = vi.spyOn(performance, "now");
			let sendElapsed = 0;
			sendClock.mockImplementation(() => { sendElapsed += 5000; return sendElapsed; });
			const { verdict, trace } = await goFixtureCli("send", "Fixture prompt").finally(() => sendClock.mockRestore());
			expect(trace.map(({ stage }) => stage)).toEqual([
				"validating", "attaching", "observing", "typing", "typed", "waiting_for_send",
				"send_ready", "dispatch_started", "dispatch_acknowledged", "confirming", "confirmation_sample", "sent",
			]);
			expect(trace.find(({ stage }) => stage === "confirmation_sample")).toEqual({
				stage: "confirmation_sample", timestamp: expect.any(String), visibility: "hidden",
				baselineUserCount: 1, userCount: 2, promptMatches: true, composerEmpty: true,
				documentMatches: true, taskMatches: true, userKeyPresent: true,
			});
			expect(verdict).toMatchObject({ state: "sent", action: "click", userKey: `${goPath.split("/").at(-1)}:2` });
			const clock = vi.spyOn(performance, "now");
			let elapsed = 0;
			clock.mockImplementation(() => { elapsed += 5000; return elapsed; });
			try {
				const wait = await goFixtureCli("wait", JSON.stringify(verdict));
				expect(wait.verdict).toMatchObject({
					state: "done", text: "Second answer", approval_mode: "Ask for approval",
				});
				expect(wait.trace.filter(({ stage }) => stage === "frame_forced")).toEqual([
					{ stage: "frame_forced", timestamp: expect.any(String), count: 1 },
				]);
			} finally {
				clock.mockRestore();
			}
		} else {
			let elapsed = 0;
			const sampleTimes: number[] = [];
			const frameCounts: number[] = [];
			const trace = (stage: string, _visibility: unknown, detail?: ChatTraceDetail) => {
				if (stage === "confirmation_sample") sampleTimes.push(elapsed);
				if (stage === "frame_forced" && detail && "count" in detail) frameCounts.push(detail.count);
			};
			const initialPause = async (ms = 250) => {
				elapsed += ms;
				if (target === "delayed" && elapsed === 2000) {
					assert(appendLateEcho);
					appendLateEcho();
				}
			};
			const result = await withChatCdpPage({
				port: 9333,
				provider: "superhuman",
				target: target === "task" ? parseChatTarget(goPath) : existing ? "current" : "new",
			}, async (page) => {
				const sent = await sendChat(page, "Fixture prompt", {
					now: () => elapsed,
					pause: initialPause,
					timeoutMs: target === "framed" ? 4000 : undefined,
					trace,
				});
				if (target === "framed") {
					assert(sent.state === "sent");
					expect(await waitChat(page, sent, {
						now: () => elapsed, pause: initialPause, timeoutMs: 4000, stableMs: 250, trace,
					})).toMatchObject({ state: "done", text: "Second answer" });
					expect(frameCounts).toEqual([1, 1]);
					expect(screenshot).toHaveBeenCalledTimes(2);
				}
				const inspected = await page.inspect();
				expect(inspected.filter(({ role }) => role === "user").at(-1)).toEqual({
					role: "user", keys: [{ name: "data-testid", value: "UserChatMessage" }], textNodeCount: 1,
				});
				return sent;
			});
			if (target === "delayed") {
				expect(result).toMatchObject({ state: "sent", action: "click" });
				expect(sampleTimes).toEqual([0, 250, 500, 750, 1000, 1250, 1500, 1750, 2000]);
			} else if (target === "uncertain") {
				expect(sampleTimes).toHaveLength(120);
				expect(sampleTimes[0]).toBe(0);
				expect(sampleTimes.at(-1)).toBe(29_750);
				expect(elapsed).toBe(30_000);
				expect(result).toMatchObject({
					state: "uncertain", reason: "send_unconfirmed", baselineUserCount: 1,
					baselineLastAssistantKey: "10000000-0000-4000-8000-000000000001",
				});
				const { baselineLastAssistantKey: _missing, ...incomplete } = result as {
					baselineLastAssistantKey: string;
				};
				const attaches = cdp.attach.mock.calls.length;
				expect((await goFixtureCli("wait", JSON.stringify({ ...incomplete, tabId: tab.id, port: 9333 }))).verdict)
					.toMatchObject({ state: "failed", reason: "invalid_receipt" });
				expect(cdp.attach.mock.calls).toHaveLength(attaches);
				assert(appendLateEcho);
				appendLateEcho();
				const clock = vi.spyOn(performance, "now");
				clock.mockImplementation(() => { elapsed += 5000; return elapsed; });
				try {
					expect((await goFixtureCli("wait", JSON.stringify({ ...result, tabId: tab.id, port: 9333 }))).verdict)
						.toMatchObject({ state: "done", text: "Second answer", approval_mode: "Ask for approval" });
				} finally {
					clock.mockRestore();
				}
			} else {
				expect(result).toMatchObject({
					state: "sent",
					action: "click",
					userKey: `${goPath.split("/").at(-1)}:${target === "new" ? 0 : target === "framed" ? 2 : 4}`,
				});
			}
		}
		expect(pageTimer).not.toHaveBeenCalled();
		expect(animationFrame).not.toHaveBeenCalled();
		expect(inputs).toEqual(["Fixture prompt"]);
		expect(clicks).toEqual(["Send message"]);
		expect(insert).not.toHaveBeenCalled();
		expect(key).not.toHaveBeenCalled();
		if (!existing) expect(screenshot).not.toHaveBeenCalled();
		if (existing) expect(navigate).not.toHaveBeenCalled();
		else expect(navigate).toHaveBeenCalledExactlyOnceWith({ url: target === "new" ? goRoot : goUrl.href });
	},
);

const effortFixtures = [
	{ scenario: "CLI reports composer mismatch without draft text", cli: true, mismatch: true, current: true, start: 2, moves: [], final: 2, reason: "composer_mismatch" },
	{ scenario: "closed Astra Extra High already proves Heavy", astra: true, heavy: true, closedPill: "Extra High", inertPicker: true, start: 3, moves: [], restore: false, final: 3 },
	{ scenario: "closed Astra restores focus before a long draft", astra: true, heavy: true, closedPill: "Extra High", inertPicker: true, longDraft: true, start: 3, moves: [], restore: false, final: 3 },
	{ scenario: "closed Astra clears an exact draft with stale rendered text", astra: true, heavy: true, closedPill: "Extra High", inertPicker: true, longDraft: true, staleDraft: true, start: 3, moves: [], final: 3, reason: "composer_mismatch" },
	{ scenario: "closed Astra reports an unconfirmed stale draft", astra: true, heavy: true, closedPill: "Extra High", inertPicker: true, longDraft: true, staleDraft: true, editedDraft: true, start: 3, moves: [], final: 3, reason: "composer_mismatch" },
	{ scenario: "closed Astra Max already proves Max", astra: true, max: true, closedPill: "Max", inertPicker: true, start: 4, moves: [], restore: false, final: 4 },
	{ scenario: "closed Astra High uses the popup for Heavy", astra: true, heavy: true, closedPill: "High", start: 2, moves: [1], restore: false, final: 3 },
	{ scenario: "closed Astra Extra High loses proof after typing", astra: true, heavy: true, closedPill: "Extra High", inertPicker: true, changedPill: true, start: 3, moves: [], final: 3, reason: "effort_unconfirmed", predicate: "menu_not_expanded" },
	{ scenario: "closed Astra Extra High cannot prove a changed route", astra: true, heavy: true, closedPill: "Extra High", inertPicker: true, navigate: true, start: 3, moves: [], final: 3, reason: "effort_unconfirmed", predicate: "route_changed" },
	{ scenario: "Astra merged picker proves Heavy", astra: true, heavy: true, start: 2, moves: [1], restore: false, final: 3 },
	{ scenario: "Astra hidden slider without aria-controls", astra: true, heavy: true, uncontrolled: true, start: 2, moves: [1], restore: false, final: 3 },
	{ scenario: "Astra refuses mismatched selected stop count", astra: true, heavy: true, wrongOrdinal: true, start: 2, moves: [], final: 2, reason: "effort_unconfirmed", predicate: "ordinal_mismatch" },
	{ scenario: "Astra rechecks stop count after typing", astra: true, heavy: true, ordinalChanges: true, start: 2, moves: [1], restore: false, final: 3, reason: "effort_unconfirmed", predicate: "ordinal_mismatch" },
	{ scenario: "Astra max", astra: true, max: true, start: 2, moves: [2], restore: false, final: 4 },
	{ scenario: "Astra restores the prior label and slider index", astra: true, heavy: true, start: 1, moves: [2, -2], final: 1 },
	{ scenario: "Astra refuses Max at index five", astra: true, max: true, maxAtEnd: true, start: 1, moves: [3], restore: false, final: 4, reason: "effort_unconfirmed", predicate: "label_mismatch" },
	{ scenario: "Astra confirms the selected label again after typing", astra: true, max: true, changedLabel: true, start: 2, moves: [2], restore: false, final: 4, reason: "effort_unconfirmed", predicate: "label_mismatch" },
	{ scenario: "Astra refuses an unsupported slider range", astra: true, heavy: true, unsupportedRange: true, start: 2, moves: [], final: 2, reason: "effort_unconfirmed", predicate: "slider_range" },
	{ scenario: "Astra refuses reordered Heavy", astra: true, heavy: true, reordered: true, start: 2, moves: [1], restore: false, final: 3, reason: "effort_unconfirmed", predicate: "label_mismatch" },
	{ scenario: "Astra omits the effort label", astra: true, heavy: true, missingLabel: true, cli: true, start: 2, moves: [], final: 2, reason: "effort_unconfirmed", predicate: "label_mismatch" },
	{ scenario: "Astra has two effort labels", astra: true, heavy: true, duplicate: true, start: 2, moves: [], final: 2, reason: "effort_unconfirmed", predicate: "label_mismatch" },
	{ scenario: "inspect-effort reads and closes the popup", astra: true, inspectEffort: true, start: 3, moves: [], final: 3 },
	{ scenario: "inspect-effort waits for the closing transition", astra: true, inspectEffort: true, delayedClose: true, start: 2, moves: [], final: 2 },
	{ scenario: "inspect-effort refuses when the popup stays open", astra: true, inspectEffort: true, keepsOpen: true, start: 2, moves: [], final: 2 },
	{ scenario: "Astra selected label contradicts index", astra: true, max: true, wrongSelectedLabel: true, start: 2, moves: [2], restore: false, final: 4, reason: "effort_unconfirmed", predicate: "label_mismatch" },
	{ scenario: "Astra Max is locked", astra: true, max: true, blocked: true, locked: true, start: 2, moves: [], final: 2, reason: "effort_unavailable", predicate: "locked" },
	{ scenario: "Astra Max usage limited", astra: true, max: true, quota: true, start: 2, moves: [2], restore: false, final: 4, reason: "effort_limited", predicate: "usage_limited" },
	{ scenario: "Astra selection changes after typing", astra: true, heavy: true, reset: true, start: 2, moves: [1], restore: false, final: 2, reason: "effort_unconfirmed", predicate: "selection_changed" },
	{ scenario: "Astra route changes after typing", astra: true, heavy: true, navigate: true, start: 2, moves: [1], final: 2, reason: "effort_unconfirmed", predicate: "route_changed" },
	{ scenario: "explicit max drags to Pro", max: true, start: 2, moves: [2], restore: false, final: 4 },
	{ scenario: "explicit Pro is selected but usage is limited", max: true, quota: true, start: 2, moves: [2], restore: false, final: 4, reason: "effort_limited" },
	{ scenario: "explicit Pro is locked by the usage limit", max: true, quota: true, blocked: true, locked: true, start: 2, moves: [2], restore: false, final: 2, reason: "effort_limited" },
	{ scenario: "omitted effort keeps Standard without touching the slider", current: true, start: 2, moves: [], final: 2 },
	{ scenario: "a Standard request does not reselect Pro", noProRestore: true, moves: [-2], final: 2 },
	{ scenario: "standard and default restore", start: 3, moves: [-1, 1], final: 3, sentRoute: true },
	{ scenario: "background tab activates before slider interaction", background: true, restore: false, moves: [-2], final: 2 },
	{ scenario: "simple view restores index zero", simple: true, start: 0, moves: [2, -2], final: 0 },
	{ scenario: "already at requested effort", start: 2, moves: [], final: 2 },
	{ scenario: "live sentence and persistent quota banner", live: true, quota: true, start: 3, moves: [-1, 1], final: 3 },
	{ scenario: "quota banner alone cannot explain an immobile slider", quota: true, blocked: true, reason: "effort_unconfirmed", moves: [-2], final: 4 },
	{ scenario: "hidden slider inside the controlled popover", suppressed: "hidden", reason: "effort_unavailable", moves: [], final: 4 },
	{ scenario: "inert slider inside the controlled popover", suppressed: "inert", reason: "effort_unavailable", moves: [], final: 4 },
	{ scenario: "aria-hidden fallback slider without aria-controls", suppressed: "aria-hidden", reason: "effort_unavailable", moves: [], final: 4 },
	{ scenario: "missing level", missing: true, reason: "effort_unavailable", moves: [], final: 4 },
	{ scenario: "quota blocks requested position", quota: true, blocked: true, locked: true, reason: "effort_unavailable", moves: [-2], final: 4 },
	{ scenario: "stale visible label", stale: true, reason: "effort_unconfirmed", moves: [-2], final: 2 },
	{ scenario: "reset after typing", reset: true, start: 3, reason: "effort_unconfirmed", moves: [-1], final: 3 },
	{ scenario: "SPA navigation before dispatch", navigate: true, start: 3, reason: "effort_unconfirmed", moves: [-1], final: 3 },
	{ scenario: "restore fails after verified send", restoreFails: true, start: 3, moves: [-1, 1], final: 2 },
	{ scenario: "current leaves effort alone", current: true, moves: [], final: 4 },
];

type EffortFixtureRow = (typeof effortFixtures)[number];
type EffortFixture = Pick<EffortFixtureRow, "scenario" | "moves" | "final"> &
	Partial<Omit<EffortFixtureRow, "scenario" | "moves" | "final">>;

interface PowerSliderFixture {
	effort?: "light";
	heading?: string;
	marker?: "missing" | "misplaced" | "duplicate";
	ordinal?: number;
	pickerClicks?: number;
	fixedPill?: string;
}

async function runEffortFixture(fixture: EffortFixture, power?: PowerSliderFixture) {
	const { document, window } = parseHTML(readFileSync(
		new URL(power ? "../fixtures/chat-cdp/effort-power-slider.html" : "../fixtures/chat-cdp/effort-slider.html", import.meta.url), "utf8",
	));
	const button = document.querySelector("button")!;
	const slider = document.querySelector<HTMLElement>('[role="slider"]')!;
	const status = document.querySelector('[role="status"]')!;
	const popup = document.querySelector("[data-radix-popper-content-wrapper]")!;
	const composer = document.querySelector<HTMLElement>('[role="textbox"]')!;
	const conversation = document.querySelector("main")!;
	const active = (node: Element) => Object.defineProperty(document, "activeElement", { configurable: true, value: node });
	Object.defineProperty(document, "visibilityState", { value: "visible" });
	let focusCalls = 0;
	composer.focus = () => {
		focusCalls++;
		active(composer);
	};
	const prompt = fixture.longDraft
		? "[" + ("Synthetic paragraph. ".repeat(50) + "\n\n").repeat(25).slice(0, 25_051)
		: "Reply OK";
	if (fixture.longDraft) active(composer);
	slider.focus = () => active(slider);
	const toggle = (open: boolean) => {
		button.setAttribute("aria-expanded", String(open));
		popup.toggleAttribute("hidden", !open);
	};
	const labels = ["Fixture 1", "Light", "Standard", "Extra High", "Pro"];
	const effortLabel = document.querySelector("[data-effort-only]") ?? document.createElement("span");
	const stops: Element[] = power ? [...slider.parentElement!.querySelectorAll("span[data-selected]")] : [];
	const otherMaximum = power?.marker === "misplaced" || power?.marker === "duplicate"
		? document.createElement("span") : null;
	if (otherMaximum) effortLabel.after(otherMaximum);
	if (fixture.astra) {
		labels[4] = "Max";
		labels.push("Pro");
		if (fixture.reordered) [labels[3], labels[4]] = [labels[4]!, "Heavy"];
		if (fixture.maxAtEnd) [labels[3], labels[4], labels[5]] = ["Pro", "Heavy", "Max"];
		const menu = popup.querySelector('[role="menu"]')!;
		menu.setAttribute("data-merged-picker", "true");
		const header = document.createElement("div");
		header.setAttribute("data-effort-header", "true");
		const model = document.createElement("span");
		model.textContent = "6.3 Astra";
		model.setAttribute("data-model-selection-label", "");
		model.setAttribute("aria-describedby", "fixture-opaque-reference");
		header.append(model);
		effortLabel.setAttribute("data-effort-only", "");
		if (!fixture.missingLabel) header.append(effortLabel);
		if (fixture.duplicate) {
			const duplicate = effortLabel.cloneNode();
			duplicate.textContent = "Extra High";
			header.append(duplicate);
		}
		menu.prepend(header);
		slider.setAttribute("aria-valuemax", fixture.unsupportedRange ? "6" : "5");
		slider.setAttribute("aria-hidden", "true");
		const rail = slider.parentElement!;
		rail.setAttribute("data-model-picker-power-slider", "");
		const row = document.createElement("div");
		row.setAttribute("role", "menuitem");
		row.setAttribute("data-reasoning-slider", "true");
		rail.replaceWith(row);
		row.append(rail);
		for (const index of labels.keys()) {
			const stop = document.createElement("span");
			stop.setAttribute("data-value", String(index));
			if (fixture.locked && index === 4) stop.setAttribute("aria-disabled", "true");
			rail.append(stop);
			stops.push(stop);
		}
		status.setAttribute("aria-live", "polite");
		status.textContent = "Synthetic status";
		if (fixture.inspectEffort) {
			conversation.textContent = "Outside transcript must never be reported";
			composer.textContent = "Outside draft must never be reported";
		}
	}
	const stepWidth = 100 / (labels.length - 1);
	const show = (value: number, refreshLabel = true) => {
		slider.setAttribute("aria-valuenow", String(value));
		for (const [index, stop] of stops.entries()) {
			stop.setAttribute("data-selected", String(index <= value - Number(Boolean(fixture.wrongOrdinal))));
		}
		if (refreshLabel && fixture.astra) effortLabel.textContent = fixture.wrongSelectedLabel && value === 4 ? "Extra High" : labels[value]!;
		if (power && refreshLabel) {
			effortLabel.textContent = power.heading ?? (value === 4 ? "Pro" : labels[value]!);
			button.textContent = power.fixedPill ?? (value === 4 ? "6 Pro" : "6 Thinking");
			const atMaximum = value === 4;
			if (atMaximum && power.marker !== "missing" && power.marker !== "misplaced") {
				effortLabel.setAttribute("data-maximum", "true");
			} else effortLabel.removeAttribute("data-maximum");
			if (atMaximum) otherMaximum?.setAttribute("data-maximum", "true");
			else otherMaximum?.removeAttribute("data-maximum");
		}
		if (refreshLabel && !fixture.astra && !power) status.textContent =
			`${labels[value]}, ${value + 1} of ${labels.length}${fixture.live ? ". Use Left and Right arrow keys to adjust power" : ""}`;
	};
	if (fixture.simple || fixture.uncontrolled) button.removeAttribute("aria-controls");
	if (fixture.live) {
		popup.append(status);
		slider.setAttribute("aria-hidden", "true");
		slider.setAttribute("tabindex", "-1");
		slider.setAttribute("aria-orientation", "horizontal");
		slider.setAttribute("data-orientation", "horizontal");
		slider.setAttribute("data-radix-collection-item", "");
		slider.setAttribute("style", "transform: translateX(-50%)");
	}
	if (power?.ordinal !== undefined) status.textContent = `Fixture, ${power.ordinal} of 5`;
	show(fixture.start ?? 4);
	if (fixture.closedPill) button.textContent = "6.3 Astra " + fixture.closedPill;
	if (fixture.quota) popup.querySelector("p")!.textContent = "Usage limit reached";
	if (fixture.locked && !fixture.astra) {
		const tick = document.createElement("button");
		tick.setAttribute("data-value", fixture.max ? "4" : "2");
		tick.setAttribute("aria-disabled", "true");
		popup.querySelector('[role="menu"]')!.append(tick);
	}
	if (fixture.suppressed) {
		slider.parentElement!.setAttribute(fixture.suppressed, "true");
		if (fixture.suppressed === "aria-hidden") button.removeAttribute("aria-controls");
	}
	if (fixture.missing) slider.remove();
	let opensAt = 0;
	let hidesAt = 0;
	const pickerClicks = vi.fn();

	const typed = vi.fn();
	const submitted = vi.fn();
	const moves: number[] = [];
	let pressedAt: number | undefined;
	let movedTo: number | undefined;
	const trace: string[] = [];
	const probes: ChatTraceDetail[] = [];
	let location = new URL(tab.url);
	let foreground = !("background" in fixture);
	const bringToFront = vi.fn(async () => { foreground = true; });
	cdp.attach.mockResolvedValue({
		close: vi.fn().mockResolvedValue(undefined),
		Page: { bringToFront, captureScreenshot: vi.fn().mockRejectedValue(new Error("Fixture has no screenshot")) },
		Runtime: {
			evaluate: async ({ expression }: { expression: string }) => {
				if (hidesAt && performance.now() >= hidesAt) {
					popup.setAttribute("hidden", "");
					hidesAt = 0;
				}
				if (opensAt && performance.now() >= opensAt) {
					slider.removeAttribute("hidden");
					opensAt = 0;
				}
				for (const node of document.querySelectorAll("*")) {
					Object.defineProperty(node, "getBoundingClientRect", {
						configurable: true,
						value: () => {
							const width = node === slider.parentElement ? 100 : fixture.live && node === slider ? 0 : 10;
							const left = node === slider
								? Number(slider.getAttribute("aria-valuenow")) * stepWidth - width / 2 : 0;
							return { width, height: 10, left, top: 0 };
						},
					});
				}
				return { result: { value: runInNewContext(expression, {
					document, window, location, performance: { timeOrigin: 123 },
					EventTarget: window.EventTarget, Element: window.Element, MouseEvent: window.Event, InputEvent: window.Event,
					getComputedStyle: () => ({ visibility: "visible", display: "block" }),
				}) } };
			},
		},
		Input: {
			insertText: async ({ text }: { text: string }) => {
				typed();
				composer.textContent = fixture.editedDraft ? "Edited draft" : fixture.mismatch ? "Reply NO" : text;
				// Model an editor whose rendered text stays stale until focus was
				// restored before insertion. The full draft is still in the DOM.
				if (fixture.longDraft || fixture.staleDraft) {
					const stale = fixture.staleDraft || focusCalls < 2;
					Object.defineProperty(composer, "innerText", { configurable: true, get: () => stale ? "" : composer.textContent });
				}
				if (fixture.reset || fixture.navigate) show(fixture.start ?? 4);
				if (fixture.changedLabel) effortLabel.textContent = "Pro";
				if (fixture.changedPill) button.textContent = "6.3 Astra High";
				if (fixture.ordinalChanges) stops[0]!.setAttribute("data-selected", "false");
				if (fixture.navigate) location = new URL("/c/fixture-other", tab.url);
			},
			dispatchMouseEvent: async ({ type, x, buttons }: { type: string; x: number; buttons?: number }) => {
				if (!foreground) return;
				if (type === "mousePressed") {
					expect(pressedAt).toBeUndefined();
					pressedAt = x;
				} else if (type === "mouseMoved" && pressedAt !== undefined) {
					expect(buttons).toBe(1);
					if (fixture.maxAtEnd) expect(Math.round(x / stepWidth)).toBeLessThan(5);
					movedTo = x;
				} else if (type === "mouseReleased") {
					expect(pressedAt).toBeDefined();
					const start = pressedAt as number;
					pressedAt = undefined;
					if (movedTo === undefined) {
						pickerClicks();
						if (fixture.inertPicker) return;
						const wasOpen = button.getAttribute("aria-expanded") === "true";
						if (wasOpen && fixture.delayedClose) {
							button.setAttribute("aria-expanded", "false");
							hidesAt = performance.now() + 75;
						} else if (!fixture.keepsOpen || !wasOpen) {
							toggle(!wasOpen);
						}
						if (fixture.live && button.getAttribute("aria-expanded") === "true") {
							slider.setAttribute("hidden", "");
							opensAt = performance.now() + 57;
						}
						return;
					}
					expect(x).toBe(movedTo);
					movedTo = undefined;
					expect(Math.round(start / stepWidth)).toBe(Number(slider.getAttribute("aria-valuenow")));
					const target = Math.round(x / stepWidth);
					moves.push(target - Number(slider.getAttribute("aria-valuenow")));
					if (!fixture.blocked && !(fixture.restoreFails && submitted.mock.calls.length)) show(target, !fixture.stale);
				}
			},
			dispatchKeyEvent: async ({ key, type }: { key: string; type: string }) => {
				if (type !== "keyDown") return;
				expect(key).toBe("Enter");
				submitted();
				if (fixture.sentRoute) location = new URL("/c/fixture-sent", tab.url);
				expect(document.activeElement).toBe(composer);
				expect(slider.getAttribute("aria-valuenow")).toBe(fixture.current ? String(fixture.start ?? 4) : fixture.max ? "4" : fixture.heavy ? "3" : power?.effort === "light" ? "1" : "2");
				composer.textContent = "";
				conversation.innerHTML = '<section data-turn-key="sent"><div data-user-message-bubble="true"></div></section>';
				const bubble = conversation.querySelector("[data-user-message-bubble]")!;
				bubble.textContent = prompt;
				if (fixture.longDraft) Object.defineProperty(bubble, "innerText", { value: prompt });
			},
		},
	});
	if (fixture.inspectEffort) {
		const result = await runChatCdpFixture(["inspect-effort", "--provider", "chatgpt", "--tab", tab.id]);
		if (fixture.keepsOpen) {
			expect(result).toMatchObject({ state: "failed", reason: "effort_unconfirmed" });
			expect(result).not.toHaveProperty("nodes");
		} else {
			expect(result).toMatchObject({
				slider: { min: 0, max: 5, now: fixture.start },
				heading: labels[fixture.start ?? 4],
				nodes: expect.arrayContaining([
					expect.objectContaining({ tag: "span", text: "6.3 Astra", attributes: { "data-model-selection-label": "", "aria-describedby": "[redacted]" } }),
					expect.objectContaining({ tag: "span", role: "slider", attributes: expect.objectContaining({ "aria-hidden": "true" }) }),
				]),
			});
			expect(button.getAttribute("aria-expanded")).toBe("false");
			expect(popup.hasAttribute("hidden")).toBe(true);
		}
		expect(JSON.stringify(result)).not.toContain("Outside");
		expect(moves).toEqual([]);
		expect(slider.getAttribute("aria-valuenow")).toBe(String(fixture.start));
		expect(typed).not.toHaveBeenCalled();
		expect(submitted).not.toHaveBeenCalled();
		return;
	}
	const sendWithAdapter = () => withChatCdpPage({ port: 9333, target: "current", activateForMenus: "background" in fixture }, (page) =>
		sendChat(page, prompt, {
			now: () => performance.now(), timeoutMs: 100, pause: async () => {}, trace: (stage, _visibility, detail) => {
				trace.push(stage);
				if (stage === "effort_probe" && detail) probes.push(detail);
			},
			effort: power?.effort ?? (fixture.current ? undefined : fixture.max ? "max" : fixture.heavy ? "heavy" : "standard"), effortRestore: fixture.restore,
		}));
	const diagnostic = fixture.cli ? fixture.mismatch ? {
		reason: "composer_mismatch",
		composer_mismatch: {
			expected_length: 8, observed_length: 8, offset: 6, expected_code_point: 79, observed_code_point: 78,
		},
	} : { reason: fixture.reason, effort_predicate: fixture.predicate } : undefined;
	const sendWithCli = async () => {
		const directory = mkdtempSync(join(tmpdir(), "chat-cdp-prompt-"));
		try {
			const file = join(directory, "prompt.txt");
			writeFileSync(file, "Reply OK");
			const state = join(directory, "state");
			vi.stubEnv("XDG_STATE_HOME", state);
			const diag = join(state, "chat-cdp", "diag");
			if (fixture.mismatch) {
				mkdirSync(diag, { recursive: true, mode: 0o700 });
				for (let day = 1; day <= 20; day++) {
					writeFileSync(join(diag, `2000-01-${String(day).padStart(2, "0")}T00:00:00.000Z-composer_mismatch.json`), "{}");
				}
				writeFileSync(join(diag, "unrelated.json"), "{}");
			}
			const result = await runChatCdpFixture([
				"send", "--tab", tab.id, "--prompt-file", file, "--effort", fixture.heavy ? "heavy" : "current",
			], diagnostic);
			if (fixture.mismatch) {
				const filenames = readdirSync(diag).sort();
				expect(filenames).toHaveLength(21);
				expect(filenames[0]).toBe("2000-01-02T00:00:00.000Z-composer_mismatch.json");
				expect(filenames.at(-1)).toBe("unrelated.json");
				const path = join(diag, filenames.at(-2)!);
				expect(statSync(diag).mode & 0o777).toBe(0o700);
				expect(statSync(path).mode & 0o777).toBe(0o600);
				const digest = createHash("sha256").update("123").digest("hex");
				expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
					editors: 1, regions: 1, composer_null: false,
					text_branch: "fallback", paragraph_count: 0, child_tags: [],
					expected_length: 8, observed_length: 8,
					baseline_document_sha256: digest, observed_document_sha256: digest,
				});
			}
			return result;
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	};
	const result = await (fixture.cli ? sendWithCli() : sendWithAdapter());
	if (diagnostic) expect(result).toMatchObject(diagnostic);
	expect(bringToFront).toHaveBeenCalledTimes("background" in fixture || fixture.cli ? 1 : 0);
	if (fixture.reason) {
		expect(result).toMatchObject({ state: "failed", reason: fixture.reason });
		expect(submitted).not.toHaveBeenCalled();
		if (fixture.predicate) expect(result).toMatchObject({ effort_predicate: fixture.predicate });
		if (fixture.reset && !fixture.astra) expect(result).toMatchObject({ cleared: true, composer_left_text: false, effort_restored: true });
		if (fixture.navigate && !fixture.closedPill) expect(result.effort_restored).toBe(false);
		expect(typed).toHaveBeenCalledTimes(fixture.reset || fixture.navigate || fixture.mismatch || fixture.changedLabel || fixture.changedPill || fixture.ordinalChanges || fixture.staleDraft ? 1 : 0);
	} else {
		if (power) expect(result.reason, JSON.stringify(result)).toBeUndefined();
		expect(result, JSON.stringify(result)).toMatchObject({ state: "sent" });
		expect(submitted).toHaveBeenCalledTimes(1);
		if (!fixture.current) {
			expect(trace).toContain("effort_set");
			expect(trace.indexOf("effort_set")).toBeLessThan(trace.indexOf("typed"));
		}
		if (fixture.noProRestore) expect(result).not.toHaveProperty("effort_restored");
		else if (fixture.restore !== false && !fixture.current && fixture.start !== 2) {
			expect(result.effort_restored).toBe(!fixture.restoreFails);
		}
	}
	if (fixture.staleDraft) {
		expect(result).toMatchObject({
			composer_mismatch: { expected_length: 25_052, observed_length: 0 },
			cleared: !fixture.editedDraft,
			composer_left_text: Boolean(fixture.editedDraft),
		});
		expect(composer.textContent).toBe(fixture.editedDraft ? "Edited draft" : "");
	}
	if (fixture.changedPill) {
		expect(result).toMatchObject({ cleared: true, composer_left_text: false });
		expect(composer.textContent).toBe("");
	}

	if (fixture.inertPicker && !fixture.reason) {
		expect(pickerClicks).not.toHaveBeenCalled();
		expect(probes).toMatchObject([
			{ mode: "set", branch: "effort_already_set" },
			{ mode: "verify", branch: "effort_already_set" },
		]);
	}

	if (fixture.closedPill === "High") {
		expect(pickerClicks).toHaveBeenCalled();
		expect(probes).toMatchObject([{ branch: "confirmed" }, { branch: "confirmed" }]);
	}

	if (fixture.live) {
		expect(probes).toEqual([
			{ mode: "set", sessionFound: true, buttonVisible: true, buttonEnabled: true, expanded: true,
				sliderFound: true, value: 2, positionMatched: true, locked: false, branch: "confirmed" },
			{ mode: "verify", sessionFound: true, buttonVisible: true, buttonEnabled: true, expanded: true,
				sliderFound: true, value: 2, positionMatched: true, locked: false, branch: "confirmed" },
			{ mode: "restore", sessionFound: true, buttonVisible: true, buttonEnabled: true, expanded: true,
				sliderFound: true, value: 3, positionMatched: true, locked: false, branch: "confirmed" },
		]);
	}
	if (power?.pickerClicks !== undefined) expect(pickerClicks).toHaveBeenCalledTimes(power.pickerClicks);
	if (fixture.blocked) {
		expect(probes[0]).toMatchObject(fixture.locked
			? { value: fixture.start ?? 4, locked: true, branch: fixture.astra ? fixture.predicate : fixture.max ? "usage_limit" : "target_locked" }
			: { value: fixture.start ?? 4, locked: false, branch: "drag_unconfirmed" });
	}
	expect(moves).toEqual(fixture.moves);
	expect(slider.getAttribute("aria-valuenow")).toBe(String(fixture.final));
}

test.each(effortFixtures)("ChatGPT effort fixture: $scenario", (fixture) => runEffortFixture(fixture));

test("ChatGPT power-slider fixture: live 12-23 structure proves Pro from Medium", () =>
	runEffortFixture({ scenario: "max from Medium", max: true, start: 2, moves: [2], restore: false, final: 4 }, {}));

const proAtMaximum = { max: true, start: 4, moves: [], restore: false, final: 4 };
const unconfirmedPro = { reason: "effort_unconfirmed", predicate: "label_mismatch" };

test.each([
	{ scenario: "reopens an already-selected Pro pill before setting and dispatch", power: { pickerClicks: 4 } },
	{ scenario: "accepts an ordinal row that agrees", power: { ordinal: 5 } },
	{ scenario: "rejects the wrong heading despite the Pro pill", power: { heading: "Extra High" }, ...unconfirmedPro },
	{ scenario: "rejects a missing maximum marker despite the Pro pill", power: { marker: "missing" as const }, ...unconfirmedPro },
	{ scenario: "rejects the maximum marker on a different span", power: { marker: "misplaced" as const }, ...unconfirmedPro },
	{ scenario: "rejects two visible maximum markers", power: { marker: "duplicate" as const }, ...unconfirmedPro },
	{ scenario: "rejects four filled ticks at maximum", power: {}, wrongOrdinal: true, ...unconfirmedPro, predicate: "ordinal_mismatch" },
	{ scenario: "rejects a conflicting ordinal row", power: { ordinal: 4 }, ...unconfirmedPro, predicate: "ordinal_mismatch" },
])("ChatGPT power-slider fixture: $scenario", ({ power, ...fixture }) =>
	runEffortFixture({ ...proAtMaximum, ...fixture }, power));

test("ChatGPT power-slider fixture: rejects a value below max despite the Pro pill", () =>
	runEffortFixture({
		...proAtMaximum, scenario: "below max", start: 2, final: 2, moves: [2], blocked: true,
		reason: "effort_unconfirmed", predicate: "selection_changed",
	}, { fixedPill: "6 Pro", heading: "Pro" }));

test("ChatGPT power-slider fixture: rejects a stale Thinking pill after proving Pro", () =>
	runEffortFixture({
		...proAtMaximum, scenario: "stale Thinking pill", start: 2, moves: [2], ...unconfirmedPro,
	}, { fixedPill: "6 Thinking", pickerClicks: 2 }));

test.each([
	{ scenario: "light", moves: [-1], final: 1, power: { effort: "light" as const } },
	{ scenario: "standard", start: 3, moves: [-1], final: 2, power: {} },
	{ scenario: "heavy", moves: [1], final: 3, heavy: true, power: {} },
])("ChatGPT power-slider fixture: verifies $scenario by slider value", ({ power, ...fixture }) =>
	runEffortFixture({ start: 2, restore: false, ...fixture }, power));

test("the CLI rejects an invalid effort before inspecting the prompt or attaching", () => {
	const result = spawnSync(process.execPath, [
		"--import", "tsx", "bin/chat-cdp.ts", "send", "--trace",
		"--effort", "ultra", "--prompt-file", "missing-fixture.txt",
	], { encoding: "utf8" });
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("Allowed choices are current, light, standard, heavy, max");
	expect(result.stderr).not.toContain('"stage":"attaching"');
});

test.each(["hidden", "hydrated"] as const)("bound ChatGPT send preflight with a %s DOM", async (scenario) => {
	const path = "/c/readiness-fixture";
	const location = new URL(path, tab.url);
	const { document } = parseHTML("<html><body></body></html>");
	let visibility = "hidden";
	Object.defineProperty(document, "visibilityState", { get: () => visibility });
	const bringToFront = vi.fn(async () => {
		if (scenario === "hydrated") {
			visibility = "visible";
			document.body.innerHTML = '<main><form data-chatgpt-composer><div role="textbox" contenteditable="true"></div></form></main>';
			for (const node of document.querySelectorAll("*")) {
				node.getBoundingClientRect = vi.fn().mockReturnValue({ width: 10, height: 10 });
			}
		}
	});
	const use = vi.fn(async () => "ready");
	cdp.list.mockResolvedValue([{ ...tab, url: location.href }]);
	cdp.attach.mockResolvedValue({
		close: vi.fn().mockResolvedValue(undefined),
		Page: { bringToFront },
		Runtime: { evaluate: async ({ expression }: { expression: string }) => ({
			result: { value: runInNewContext(expression, {
				document, location, performance: { timeOrigin: 123 },
				getComputedStyle: () => ({ visibility: "visible", display: "block" }),
			}) },
		}) },
	});
	vi.useFakeTimers();
	try {
		const result = withChatCdpPage({
			port: 9333, target: "current", tabId: tab.id, expectedPath: path, requireReady: true,
		}, use);
		const observed = result.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(10_000);
		if (scenario === "hidden") {
			expect(await observed).toMatchObject({
				reason: "target_not_ready",
				predicates: { visibility_state: "hidden", composer_present: false, target_ready: false },
			});
			expect(use).not.toHaveBeenCalled();
		} else {
			expect(await observed).toBe("ready");
			expect(use).toHaveBeenCalledOnce();
		}
		expect(bringToFront).toHaveBeenCalledOnce();
	} finally {
		vi.useRealTimers();
	}
});

test("send refuses a measured zero CSS viewport before inspecting the composer", async () => {
	const home = mkdtempSync(join(tmpdir(), "chat-cdp-renderer-"));
	const prompt = join(home, "prompt.txt");
	writeFileSync(prompt, "fixture");
	const evaluate = vi.fn().mockResolvedValue({ result: { value: true } });
	const getLayoutMetrics = vi.fn().mockResolvedValue({
		cssLayoutViewport: { clientWidth: 0, clientHeight: 0 },
		layoutViewport: { clientWidth: 1440, clientHeight: 900 },
	});
	const reload = vi.fn();
	cdp.attach.mockResolvedValue({
		close: vi.fn().mockResolvedValue(undefined),
		Page: { getLayoutMetrics, reload },
		Runtime: { evaluate },
	});
	try {
		expect(await runChatCdpFixture([
			"send", "--tab", tab.id, "--prompt-file", prompt,
		], undefined, "failure")).toMatchObject({
			state: "failed", reason: "renderer_zero_viewport",
			viewport: { tabId: tab.id, width: 0, height: 0 },
		});
		expect(getLayoutMetrics).toHaveBeenCalledOnce();
		expect(evaluate).not.toHaveBeenCalled();
		expect(reload).not.toHaveBeenCalled();
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

function rendererRecoveryFixture(markup = "", url = new URL("/c/renderer-fixture", tab.url).href) {
	const selectedTab = { ...tab, url };
	const otherTab = { ...tab, id: "other", webSocketDebuggerUrl: tab.webSocketDebuggerUrl.replace(tab.id, "other") };
	const otherReload = vi.fn();
	const client = new EventEmitter();
	const { document } = parseHTML(markup);
	const location = new URL(url);
	let reloaded = false;
	const getLayoutMetrics = vi.fn<() => Promise<{ cssLayoutViewport?: { clientWidth: number; clientHeight: number } }>>()
		.mockResolvedValueOnce({ cssLayoutViewport: { clientWidth: 1439, clientHeight: 1 } })
		.mockResolvedValue({ cssLayoutViewport: { clientWidth: 1439, clientHeight: 812 } });
	const reload = vi.fn(async () => {
		reloaded = true;
		client.emit("Page.loadEventFired", {});
	});
	const getFrameTree = vi.fn(async () => ({
		frameTree: { frame: { url, loaderId: reloaded ? "after" : "before" } },
	}));
	const evaluate = vi.fn(async ({ expression }: { expression: string }) => ({
		result: { value: runInNewContext(expression, {
			document, location, performance: { timeOrigin: reloaded ? 200 : 100 },
			getComputedStyle: () => ({ display: "block", visibility: "visible" }),
		}) },
	}));
	cdp.list.mockResolvedValue([otherTab, selectedTab]);
	cdp.attach.mockImplementation(async ({ target }) => target === otherTab.webSocketDebuggerUrl
		? { Page: { reload: otherReload }, close: vi.fn() }
		: Object.assign(client, {
			Page: { getLayoutMetrics, reload, getFrameTree, enable: vi.fn().mockResolvedValue(undefined) },
			Runtime: { evaluate },
			"Page.loadEventFired": (listener: () => void) => {
				client.on("Page.loadEventFired", listener);
				return () => client.removeListener("Page.loadEventFired", listener);
			},
			close: vi.fn().mockResolvedValue(undefined),
		}));
	return { getLayoutMetrics, reload, otherReload, evaluate };
}

const recoveryComposer =
	'<form data-chatgpt-composer><div id="prompt-textarea" contenteditable="true"><p><br></p></div>' +
	'<button data-testid="send-button" disabled>Send</button></form>';

test("opt-in recovery reloads the selected socket once and re-measures before use", async () => {
	const { reload, otherReload, getLayoutMetrics } = rendererRecoveryFixture(recoveryComposer);
	const use = vi.fn().mockResolvedValue("ready");
	await expect(withChatCdpPage({
		port: 9333, target: "current", tabId: tab.id, rendererViewport: "recover",
	}, use)).resolves.toBe("ready");
	expect(cdp.attach).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: tab.webSocketDebuggerUrl }));
	expect(reload).toHaveBeenCalledExactlyOnceWith({ loaderId: "before" });
	expect(otherReload).not.toHaveBeenCalled();
	expect(getLayoutMetrics).toHaveBeenCalledTimes(2);
	expect(getLayoutMetrics.mock.invocationCallOrder[0]).toBeLessThan(reload.mock.invocationCallOrder[0]);
	expect(getLayoutMetrics.mock.invocationCallOrder[1]).toBeGreaterThan(reload.mock.invocationCallOrder[0]);
	expect(getLayoutMetrics.mock.invocationCallOrder[1]).toBeLessThan(use.mock.invocationCallOrder[0]);
});

test("a healthy CSS viewport never reloads even with recovery enabled", async () => {
	const { reload, getLayoutMetrics } = rendererRecoveryFixture(recoveryComposer);
	getLayoutMetrics.mockReset().mockResolvedValue({ cssLayoutViewport: { clientWidth: 1439, clientHeight: 812 } });
	const use = vi.fn().mockResolvedValue("ready");
	await expect(withChatCdpPage({
		port: 9333, target: "current", tabId: tab.id, rendererViewport: "recover",
	}, use)).resolves.toBe("ready");
	expect(getLayoutMetrics).toHaveBeenCalledOnce();
	expect(reload).not.toHaveBeenCalled();
});

test("a reload rejected by the target is never retried", async () => {
	const { reload, otherReload, getLayoutMetrics } = rendererRecoveryFixture(recoveryComposer);
	reload.mockRejectedValueOnce(Error("fixture loader changed"));
	const use = vi.fn();
	await expect(withChatCdpPage({
		port: 9333, target: "current", tabId: tab.id, rendererViewport: "recover",
	}, use)).rejects.toMatchObject({ reason: "recovery_unsafe" });
	expect(reload).toHaveBeenCalledOnce();
	expect(otherReload).not.toHaveBeenCalled();
	expect(getLayoutMetrics).toHaveBeenCalledOnce();
	expect(use).not.toHaveBeenCalled();
});

test.each([
	{ scenario: "a text draft", markup: recoveryComposer.replace("<br>", "unsent fixture") },
	{ scenario: "a draft attachment", markup: recoveryComposer.replace("</form>", '<div data-testid="attachment-chip"></div></form>') },
	{ scenario: "a streaming reply", markup: recoveryComposer + '<div data-talvt-turn-state="in_progress"></div>' },
	{ scenario: "unknown idle state", markup: recoveryComposer.replace(" disabled", "") },
	{ scenario: "missing composer", markup: "" },
	{ scenario: "Claude.ai", url: "https://claude.ai/new" },
	{ scenario: "Superhuman", url: "https://go.superhuman.com/" },
])("send refuses opt-in recovery with $scenario", async ({ markup, url }) => {
	const { reload, otherReload, getLayoutMetrics } = rendererRecoveryFixture(markup, url);
	const home = mkdtempSync(join(tmpdir(), "chat-cdp-renderer-"));
	const prompt = join(home, "prompt.txt");
	writeFileSync(prompt, "fixture");
	try {
		expect(await runChatCdpFixture([
			"send", "--tab", tab.id, "--recover-zero-viewport", "--prompt-file", prompt,
		], undefined, "failure")).toMatchObject({
			state: "failed", reason: "recovery_unsafe",
			viewport: { tabId: tab.id, width: 1439, height: 1 },
		});
		expect(getLayoutMetrics).toHaveBeenCalledOnce();
		expect(reload).not.toHaveBeenCalled();
		expect(otherReload).not.toHaveBeenCalled();
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test.each([
	{ finalMetrics: { cssLayoutViewport: { clientWidth: 0, clientHeight: 900 } }, reason: "renderer_zero_viewport" },
	{ finalMetrics: {}, reason: "target_unavailable" },
])("opt-in recovery stops after one reload with $reason", async ({ finalMetrics, reason }) => {
	const { reload, otherReload, getLayoutMetrics } = rendererRecoveryFixture(recoveryComposer);
	getLayoutMetrics.mockResolvedValue(finalMetrics);
	const use = vi.fn();
	await expect(withChatCdpPage({
		port: 9333, target: "current", tabId: tab.id, rendererViewport: "recover",
	}, use)).rejects.toMatchObject({ reason });
	expect(reload).toHaveBeenCalledOnce();
	expect(otherReload).not.toHaveBeenCalled();
	expect(getLayoutMetrics).toHaveBeenCalledTimes(2);
	expect(use).not.toHaveBeenCalled();
});

test.each(["collapsed viewport", "zero editor rect", "late collapse", "collapsed new target"] as const)(
	"ChatGPT send refuses a %s before touching the composer",
	async (scenario) => {
		const home = mkdtempSync(join(tmpdir(), "chat-cdp-viewport-"));
		vi.stubEnv("HOME", home);
		const prompt = join(home, "prompt.txt");
		writeFileSync(prompt, "Reply OK");
		const path = "/c/viewport-fixture";
		const location = new URL(path, tab.url);
		const { document } = parseHTML(
			'<main role="region" aria-label="Conversation"></main>' +
			'<form data-chatgpt-composer><div class="ProseMirror" role="textbox" contenteditable="true"></div>' +
			'<button aria-label="Send">Send</button></form>',
		);
		const composer = document.querySelector<HTMLElement>('[role="textbox"]')!;
		const send = document.querySelector("button")!;
		const focus = vi.fn();
		const insertText = vi.fn();
		const execCommand = vi.fn();
		const dispatchKeyEvent = vi.fn();
		const click = vi.fn();
		const screenshot = vi.fn();
		const bringToFront = vi.fn();
		const navigate = vi.fn().mockResolvedValue({ errorText: "Fixture refuses navigation" });
		composer.focus = focus;
		document.execCommand = execCommand;
		send.click = click;
		if (scenario !== "late collapse") composer.textContent = "Existing draft";
		const initialDraft = composer.innerHTML;
		let collapsed = false;
		Object.defineProperty(document, "visibilityState", { value: "visible" });
		for (const node of document.querySelectorAll("*")) {
			node.getBoundingClientRect = vi.fn(() => ({
				width: node === composer && scenario === "zero editor rect" ? 0 : 10,
				height: 10,
			})) as unknown as typeof node.getBoundingClientRect;
		}
		cdp.list.mockResolvedValue([{ ...tab, url: location.href }]);
		cdp.attach.mockResolvedValue({
			close: vi.fn().mockResolvedValue(undefined),
			Page: { bringToFront, navigate, captureScreenshot: screenshot },
			Input: { insertText, dispatchKeyEvent },
			Runtime: { evaluate: async ({ expression }: { expression: string }) => {
				if (scenario === "late collapse" && expression.includes("Composer changed")) collapsed = true;
				return { result: { value: runInNewContext(expression, {
					document, location, performance: { timeOrigin: 123 },
					innerWidth: scenario === "collapsed viewport" || scenario === "collapsed new target" ? 1 : 1440,
					innerHeight: scenario === "late collapse" && collapsed ? 1 : 900,
					getComputedStyle: () => ({ visibility: "visible", display: "block" }),
				}) } };
			} },
		});
		try {
			const result = await runChatCdpFixture([
				"send", "--tab=retained", "--prompt-file", prompt,
				...(scenario === "collapsed new target" ? ["--target=new"] : ["--expected-path", path]),
			], undefined, "failure");
			expect(result).toMatchObject({ state: "failed", reason: "viewport_collapsed", cleared: false });
			expect(composer.innerHTML).toBe(initialDraft);
			expect(bringToFront).toHaveBeenCalledTimes(scenario === "late collapse" ? 1 : 0);
			for (const effect of [focus, insertText, execCommand, dispatchKeyEvent, click, screenshot, navigate]) {
				expect(effect).not.toHaveBeenCalled();
			}
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	},
	15_000,
);

test("inspect-attachment refuses the hub tab before CDP access", async () => {
	const { home } = sharedTabFixture();
	try {
		expect(await runChatCdpFixture(["inspect-attachment", "--provider", "claude", "--tab", tab.id, "--port", "9333"]))
			.toMatchObject({ state: "failed", reason: "shared_tab_owned_by_hub" });
		expect(cdp.list).not.toHaveBeenCalled();
		expect(cdp.attach).not.toHaveBeenCalled();
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test.each(["removed", "outside", "ambiguous", "unchanged", "missing-input", "no-card", "cdp-error", "live-input", "duplicate-input", "failed-state", "pending-timeout"] as const)(
	"inspect-attachment reports a redacted diagnostic when removal is %s",
	async (scenario) => {
		const url = "https://claude.ai/new";
		const fixture = readFileSync(new URL("../fixtures/chat-cdp/claude-composer.html", import.meta.url), "utf8");
		const { document, window } = parseHTML(`<!doctype html><html><body>${fixture.replace("<!doctype html>", "")}</body></html>`);
		const scope = document.querySelector('[data-testid="chat-input"]')?.parentElement;
		const send = document.querySelector<HTMLButtonElement>('[data-testid="chat-input-send"]');
		assert(scope && send);
		const input = document.createElement("input");
		input.setAttribute("type", "file");
		Object.defineProperty(input, "files", { value: [], configurable: true });
		input.setAttribute("data-testid", "file-upload");
		if (scenario === "live-input") {
			input.setAttribute("aria-label", "Upload files");
			input.setAttribute("multiple", "");
			input.setAttribute("accept", "");
			input.style.display = "none";
			document.body.append(input);
		} else if (scenario !== "missing-input") {
			input.setAttribute("accept", ".md");
			scope.append(input);
		}
		const external = document.createElement("input");
		external.setAttribute("type", "file");
		external.setAttribute("multiple", "");
		external.setAttribute("hidden", "");
		external.setAttribute("aria-label", "Other upload");
		Object.defineProperty(external, "files", { value: [] });
		if (scenario === "duplicate-input") external.setAttribute("data-testid", "file-upload");
		if (scenario !== "live-input") document.body.append(external);
		Object.defineProperty(document, "visibilityState", { value: "visible" });
		const attach = document.createElement("button");
		attach.setAttribute("data-testid", "chat-input-attach");
		attach.setAttribute("aria-label", "Add files, connectors, and more");
		const clickAttach = vi.fn();
		attach.click = clickAttach;
		scope.append(attach);
		const clickSend = vi.fn();
		const type = vi.fn();
		send.click = clickSend;
		let card: Element | undefined;
		let uploadedFile: string | undefined;
		let observations = 0;
		let elapsed = 0;
		const remove = vi.fn(() => {
			expect(observations).toBeGreaterThan(2);
			if (scenario === "removed") card?.remove();
		});
		const upload = vi.fn(async ({ objectId, files }: { objectId: string; files: string[] }) => {
			expect(objectId).toBe("fixture-input");
			expect(files).toHaveLength(1);
			const [file] = files;
			assert(file);
			uploadedFile = file;
			expect(file.split("/").at(-1)).toBe("attachment-inspection.md");
			expect(readFileSync(file)).toHaveLength(20_480);
			if (scenario === "cdp-error") throw new Error("synthetic raw CDP error");
			Object.defineProperty(input, "files", { value: [{}], configurable: true });
			input.dispatchEvent(new window.Event("input", { bubbles: true }));
			if (scenario === "no-card") {
				const alert = document.createElement("div");
				alert.setAttribute("role", "alert");
				alert.textContent = "synthetic alert prose";
				document.body.append(alert);
				return;
			}
			input.dispatchEvent(new window.Event("change", { bubbles: true }));
			const holder = document.createElement("div");
			holder.innerHTML = '<section data-testid="attachment-chip" aria-busy="true" title="Markdown document"><span>attachment-inspection.md</span><small>20 KB</small><p>synthetic hidden prose</p></section><button aria-label="Manage files" data-testid="manage">Manage</button>';
			card = holder.querySelector("section") ?? undefined;
			assert(card);
			if (scenario === "failed-state" || scenario === "pending-timeout") {
				holder.setAttribute("data-cds", "MessageAttachments");
				holder.setAttribute("data-cds-composer-attachments-row", "");
				card.setAttribute("data-testid", "file-thumbnail");
				card.setAttribute("data-cds", "MessageAttachmentsFile");
				card.setAttribute("data-cds-attachment", "");
				card.setAttribute("data-variant", "compact");
				card.setAttribute("data-state", "pending");
				card.innerHTML = '<div data-cds="Card"><div data-cds-card-body><span>attachment-inspection.md</span><div data-cds-tile-content><span data-cds="Badge">Upload rejected</span><span data-cds="FileName" aria-hidden>attachment-inspection.md</span><span aria-hidden>Retry later</span></div></div></div>';
				const status = document.createElement("div");
				status.setAttribute("aria-live", "polite");
				status.textContent = "Could not upload. " + "A".repeat(350);
				document.body.append(status);
				const transcriptAlert = document.createElement("div");
				transcriptAlert.setAttribute("role", "alert");
				transcriptAlert.textContent = "synthetic transcript text";
				document.querySelector('[data-testid="pane-scroller"]')?.append(transcriptAlert);
			}
			scope.append(holder);
			const button = document.createElement("button");
			button.setAttribute("aria-label", scenario === "failed-state" ? "Remove attachment-inspection.md" : "Remove attachment");
			if (scenario === "failed-state") button.setAttribute("data-cds-attachment-remove", "");
			button.setAttribute("data-testid", "remove");
			button.click = remove;
			(scenario === "outside" ? holder : card).append(button);
			if (scenario === "ambiguous") card.append(button.cloneNode());
			if (["removed", "live-input", "failed-state"].includes(scenario)) {
				remove.mockImplementation(() => {
					expect(observations).toBeGreaterThan(2);
					holder.remove();
					Object.defineProperty(input, "files", { value: [], configurable: true });
				});
			}
		});
		cdp.list.mockResolvedValue([{ ...tab, url }]);
		cdp.attach.mockResolvedValue({
			close: vi.fn().mockResolvedValue(undefined),
			["DOM"]: { setFileInputFiles: upload },
			["Input"]: { insertText: type },
			["Runtime"]: {
				releaseObject: vi.fn(),
				evaluate: async ({ expression, returnByValue }: { expression: string; returnByValue: boolean }) => {
					if (card && ++observations === 3 && scenario !== "pending-timeout") {
						card.removeAttribute("aria-busy");
						if (scenario === "failed-state") {
							assert(uploadedFile);
							expect(readFileSync(uploadedFile)).toHaveLength(20_480);
							card.setAttribute("data-state", "failed");
						}
					}
					if (scenario === "pending-timeout" && card) elapsed = (observations - 1) * 30_000;
					for (const node of document.querySelectorAll("*")) {
						Object.defineProperty(node, "getBoundingClientRect", {
							configurable: true, value: () => ({ width: 10, height: 10 }),
						});
					}
					const value = runInNewContext(expression, {
						document, window, location: new URL(url), performance: { timeOrigin: 123 },
						["Element"]: window.Element, getComputedStyle: (node: HTMLElement) => ({ visibility: "visible", display: node.style?.display || "block" }),
					});
					return { result: !returnByValue && value === input ? { objectId: "fixture-input" } : { value } };
				},
			},
		});
		const noCard = ["missing-input", "no-card", "cdp-error", "duplicate-input"].includes(scenario);
		const clock = scenario === "pending-timeout" ? vi.spyOn(performance, "now").mockImplementation(() => elapsed) : undefined;
		const result = await runChatCdpFixture(["inspect-attachment", "--mode", "upload", "--provider", "claude", "--tab", tab.id, "--port", "9333"])
			.finally(() => clock?.mockRestore());
		expect(result.before.nodes).toEqual(expect.any(Array));
		expect(clickAttach).not.toHaveBeenCalled();
		if (scenario === "live-input") {
			expect(result.before.fileInputs).toEqual([expect.objectContaining({
				insideComposer: false, insideComposerForm: false, insideComposerRegion: false, accept: "",
				multiple: true, hidden: true, display: "none", fileCount: 0,
				attributes: { "data-testid": "file-upload", "aria-label": "Upload files" },
			})]);
			expect(result.trace).toMatchObject({ selectedInput: 0, setFileInputFiles: "ok" });
		} else {
			expect(result.before.fileInputs).toContainEqual(expect.objectContaining({
				insideComposer: false, insideComposerRegion: false, multiple: true, hidden: true,
				fileCount: 0, attributes: expect.objectContaining({ "aria-label": "Other upload" }),
			}));
		}
		expect(result.after.nodes).toEqual(expect.any(Array));
		if (noCard) {
			expect(result).toMatchObject({ state: "failed", reason: "attachment_unconfirmed" });
			const noAttempt = scenario === "missing-input" || scenario === "duplicate-input";
			expect(result.trace.setFileInputFiles).toBe(noAttempt ? "not_attempted" : scenario === "cdp-error" ? "error" : "ok");
			if (noAttempt) expect(upload).not.toHaveBeenCalled();
			expect(result.after.fileInputs).toHaveLength(scenario === "missing-input" ? 1 : 2);
			if (scenario === "no-card") {
				expect(result.after.fileInputs).toContainEqual(expect.objectContaining({
					insideComposer: true, accept: ".md", fileCount: 1, eligible: true,
				}));
				expect(result.trace.events).toEqual({ input: 1, change: 0 });
				expect(result.trace.alerts).toContainEqual({ role: "alert", textLength: 21, text: "synthetic alert prose" });
			}
			expect(JSON.stringify(result)).not.toContain("synthetic raw CDP error");
			expect(clickSend).not.toHaveBeenCalled();
			expect(type).not.toHaveBeenCalled();
			return;
		}
		expect(result.trace.events).toEqual({ input: 1, change: 1 });
		expect(result.trace.addedNodes).toEqual(expect.arrayContaining([expect.objectContaining({ tag: "section" })]));
		if (scenario === "pending-timeout") {
			assert(uploadedFile);
			try {
				expect(result).toMatchObject({ state: "failed", reason: "attachment_unconfirmed", cleared: false });
				expect(result.trace.observationMs).toBe(60_000);
				expect(result.trace.stateChanges).toEqual([
					{ state: "pending", timestamp: expect.any(String), tempFileExists: true },
				]);
				expect(result.trace.tempFile.retainedWhilePending).toBe(true);
				expect(readFileSync(uploadedFile)).toHaveLength(20_480);
				expect(remove).not.toHaveBeenCalled();
				expect(clickSend).not.toHaveBeenCalled();
			} finally {
				rmSync(join(uploadedFile, ".."), { recursive: true, force: true });
			}
			return;
		}
		if (scenario === "failed-state") {
			expect(result).toMatchObject({ state: "failed", reason: "attachment_failed", cleared: true });
			expect(result.trace.stateChanges).toEqual([
				{ state: "pending", timestamp: expect.any(String), tempFileExists: true },
				{ state: "failed", timestamp: expect.any(String), tempFileExists: true },
			]);
			expect(result.trace.tempFile).toEqual({ pathPattern: "[temp-dir]/claude-brief-[redacted]/attachment-inspection.md", sizeBytes: 20_480, retainedWhilePending: false });
			expect(result.trace.cardText).toContainEqual({ kind: "badge", text: "Upload rejected" });
			expect(result.trace.cardText).toContainEqual({ kind: "file-name", text: "attachment-inspection.md" });
			expect(result.trace.cardText).toContainEqual({ kind: "aria-hidden", text: "Retry later" });
			expect(result.trace.alerts).toContainEqual({ role: "live-region", text: "Could not upload. " + "A".repeat(282), textLength: 368 });
			expect(JSON.stringify(result)).not.toContain("synthetic transcript text");
			const file = uploadedFile;
			assert(file);
			expect(JSON.stringify(result)).not.toContain(file);
			expect(() => readFileSync(file)).toThrow(/ENOENT/);
			expect(remove).toHaveBeenCalledOnce();
			expect(clickSend).not.toHaveBeenCalled();
			expect(type).not.toHaveBeenCalled();
			return;
		}
		expect(result).toMatchObject(scenario === "removed" || scenario === "live-input"
			? { state: "inspected", cleared: true }
			: { state: "failed", reason: "attachment_remove_unconfirmed", cleared: false });
		expect(result.nodes).toEqual(expect.arrayContaining([
			expect.objectContaining({ tag: "section", attributes: { "data-testid": "attachment-chip", title: "Markdown document" } }),
			expect.objectContaining({ tag: "span", text: ["attachment-inspection.md"] }),
			expect.objectContaining({ tag: "small", text: ["20 KB"] }),
		]));
		expect(result.buttons).toEqual(expect.arrayContaining([
			expect.objectContaining({ ariaLabel: "Remove attachment", testId: "remove", insideCard: scenario !== "outside" }),
			expect.objectContaining({ ariaLabel: "Manage files", testId: "manage", insideCard: false }),
		]));
		expect(JSON.stringify(result)).not.toContain("synthetic hidden prose");
		expect(upload).toHaveBeenCalledOnce();
		expect(remove).toHaveBeenCalledTimes(["removed", "unchanged", "live-input"].includes(scenario) ? 1 : 0);
		expect(clickSend).not.toHaveBeenCalled();
		expect(type).not.toHaveBeenCalled();
	},
	20_000,
);

test.each(["exact", "mismatch", "root"] as const)("Go readiness guards the %s path", async (scenario) => {
	const taskPath = goPath;
	const path = scenario === "root" ? "/" : taskPath;
	const location = new URL(scenario === "mismatch" ? taskPath.replace(/3$/, "2") : path, goRoot);
	const { document } = parseHTML(
		readFileSync(new URL("../fixtures/chat-cdp/superhuman-two-exchanges.html", import.meta.url), "utf8"),
	);
	document.querySelector('[data-testid="chat-scrollport"]')?.setAttribute("role", "region");
	Object.defineProperty(document, "URL", { value: location.href });
	let visibility = "hidden";
	Object.defineProperty(document, "visibilityState", { get: () => visibility });
	for (const node of document.querySelectorAll("*")) {
		node.getBoundingClientRect = vi.fn().mockReturnValue({ width: 10, height: 10 });
	}
	const bringToFront = vi.fn(async () => { visibility = "visible"; });
	const use = vi.fn(async (page: ChatPage) => page.observe());
	cdp.list.mockResolvedValue([{ ...tab, url: location.href }]);
	cdp.attach.mockResolvedValue({
		close: vi.fn().mockResolvedValue(undefined),
		Page: { bringToFront },
		Runtime: { evaluate: async ({ expression }: { expression: string }) => ({
			result: { value: runInNewContext(expression, {
				document, location, performance: { timeOrigin: 123 },
				getComputedStyle: () => ({ visibility: "visible", display: "block" }),
			}) },
		}) },
	});
	const result = withChatCdpPage({
		port: 9333, target: "current", tabId: tab.id, expectedPath: path, requireReady: true, guarded: true,
	}, use);
	if (scenario === "exact") {
		await expect(result).resolves.toMatchObject({ visibility: "visible", composer: "" });
		expect(bringToFront).toHaveBeenCalledOnce();
		visibility = "hidden";
		bringToFront.mockClear();
		expect(await runChatCdpFixture([
			"turns", "--tab", tab.id, "--role", "assistant", "--since", "latest",
			"--expected-path", path, "--require-ready",
		])).toEqual({ turns: [], cursor: "20000000-0000-4000-8000-000000000002" });
		expect(bringToFront).toHaveBeenCalledOnce();
	} else {
		await expect(result).rejects.toThrow();
		expect(bringToFront).not.toHaveBeenCalled();
		expect(use).not.toHaveBeenCalled();
	}
});

const rescanHeader = "[from fixture · request.123 · 0]";
const rescanBody = "Synthetic prompt text. ".repeat(150).trimEnd();

test.each([
	{ name: "complete", state: "complete", echo: "Expected prompt", expected: true },
	{ name: "in progress", state: "streaming", echo: "Expected prompt", expected: true },
	{ name: "different echo", state: "complete", echo: "Different prompt", expected: false },
	{ name: "unanswered match", state: "complete", echo: "Expected prompt", expected: false, unanswered: true },
	{
		name: "collapsed exact header and prefix", state: "complete",
		echo: `${rescanHeader} &gt; ${rescanBody.slice(0, 2_500)}<button>Show more</button>`,
		promptText: `${rescanHeader}\n> ${rescanBody}`, expected: true,
	},
	{ name: "CDP error", state: "complete", echo: "Expected prompt", expected: false, cdpError: true },
])("ChatGPT rescan binds only its own exchange after reload ($name)", async ({
	state, echo, expected, unanswered, promptText, cdpError,
}) => {
	const directory = mkdtempSync(join(tmpdir(), "chat-cdp-rescan-"));
	const prompt = join(directory, "prompt.txt");
	writeFileSync(prompt, promptText ?? "Expected prompt");
	const location = new URL("/c/synthetic-rescan", tab.url);
	const { document } = parseHTML("<main></main>");
	const main = document.querySelector("main")!;
	const exchange = (key: string, user: string, assistant?: string, status = "complete") => `
		<div data-turn-key="${key}">
			<div data-talvt-turn-state="${status}">
				<div data-turn-transcript="live">
					<div data-transcript-key="user-message-${key}-0"><div data-accepted-prompt-id="${key}">${user}</div></div>
					${assistant ? `<div data-transcript-key="assistant-message-0"><div class="markdown">${assistant}</div></div>` : ""}
				</div>
			</div>
		</div>`;
	let timeOrigin = 100;
	let readsAfterReload = 0;
	const reload = vi.fn(async () => { timeOrigin = 200; });
	const input = vi.fn();
	cdp.list.mockResolvedValue([{ ...tab, url: location.href }]);
	cdp.attach.mockResolvedValue({
		close: vi.fn().mockResolvedValue(undefined),
		Input: new Proxy({}, { get: () => input }),
		Page: { reload },
		Runtime: { evaluate: async ({ expression }: { expression: string }) => {
			if (timeOrigin === 200 && cdpError) throw new Error("Synthetic CDP read error");
			if (timeOrigin === 200 && ++readsAfterReload === 2) {
				main.innerHTML = exchange("match", echo, unanswered ? undefined : "Bound reply", state) +
					exchange("later", "Later prompt", "Unrelated reply");
				for (const node of main.querySelectorAll("*")) {
					node.getBoundingClientRect = () => ({ width: 10, height: 10 }) as DOMRect;
				}
			}
			return { result: { value: runInNewContext(expression, {
				document, location, performance: { timeOrigin },
				getComputedStyle: () => ({ visibility: "visible", display: "block" }),
			}) } };
		} },
	});
	try {
		expect(await runChatCdpFixture([
			"rescan", "--provider", "chatgpt", "--tab", "9333:retained",
			"--expect-prompt-file", prompt, "--reload",
		], undefined, cdpError ? "failure" : "success")).toEqual(expected
			? {
				reloaded: true, reason: null,
				bound: {
					user_turn_id: "match:user",
					assistant: { state: state === "complete" ? "complete" : "in_progress", text: "Bound reply" },
				},
			}
			: { reloaded: true, bound: null, reason: expect.any(String) });
		expect(reload).toHaveBeenCalledOnce();
		expect(input).not.toHaveBeenCalled();
		expect(cdp.list).toHaveBeenCalledWith({ host: "127.0.0.1", port: 9333 });
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 10_000);
