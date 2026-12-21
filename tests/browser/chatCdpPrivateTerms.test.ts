import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const cdp = vi.hoisted(() => ({
	list: vi.fn(),
	attach: vi.fn(),
	evaluate: vi.fn(),
	insertText: vi.fn(),
	dispatchKeyEvent: vi.fn(),
}));
vi.mock("../../src/browser/cdp.js", () => ({
	// biome-ignore lint/style/useNamingConvention: CDP library API property.
	default: Object.assign(cdp.attach, { List: cdp.list }),
}));

const fixtureTerm = "sample-orchid-2378";
const termsText = `fixture-decoy\n\n${fixtureTerm}\n`;
const restrictedPrompt = `Synthetic first line.\nText containing ${fixtureTerm.toUpperCase()} as a substring.\n`;
let home: string;
let termsPath: string;
let promptPath: string;

beforeEach(async () => {
	vi.resetAllMocks();
	home = await mkdtemp(join(tmpdir(), "chat-cdp-private-"));
	termsPath = join(home, ".local/state/private-term-scan/terms.txt");
	promptPath = join(home, "prompt.txt");
	vi.stubEnv("HOME", home);
	vi.stubEnv("CODEX_OPS_PRIVATE_TERMS", undefined);
	vi.stubEnv("CODEX_OPS_CALLER", "fixture-caller");
	await mkdir(join(home, ".local/state/private-term-scan"), { recursive: true });
	await writeFile(termsPath, termsText, { mode: 0o600 });
	await writeFile(promptPath, restrictedPrompt, { mode: 0o600 });
	cdp.list.mockResolvedValue([{
		type: "page",
		id: "fixture-tab",
		url: "https://chatgpt.com/c/fixture",
		webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/fixture-tab",
	}]);
	cdp.attach.mockResolvedValue({
		close: vi.fn().mockResolvedValue(undefined),
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Input: { insertText: cdp.insertText, dispatchKeyEvent: cdp.dispatchKeyEvent },
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Runtime: { evaluate: cdp.evaluate },
		// biome-ignore lint/style/useNamingConvention: CDP protocol domain.
		Page: { getLayoutMetrics: vi.fn().mockResolvedValue({ cssLayoutViewport: { clientWidth: 0, clientHeight: 0 } }) },
	});
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(home, { recursive: true, force: true });
});

async function runSend(args = ["send"]) {
	const argv = process.argv;
	const exitCode = process.exitCode;
	const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
	const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		vi.resetModules();
		process.exitCode = undefined;
		process.argv = ["node", "chat-cdp", ...args, "--port", "9333", "--prompt-file", promptPath];
		await import("../../bin/chat-cdp.js");
		expect(stdout).toHaveBeenCalledOnce();
		const output = stdout.mock.calls[0][0];
		expect([output, ...stderr.mock.calls.flat()].join("\n").toLowerCase().includes(fixtureTerm)).toBe(false);
		return { verdict: JSON.parse(output), exit: process.exitCode };
	} finally {
		process.argv = argv;
		process.exitCode = exitCode;
		stdout.mockRestore();
		stderr.mockRestore();
	}
}

function expectNoCdp() {
	expect(cdp.list).not.toHaveBeenCalled();
	expect(cdp.attach).not.toHaveBeenCalled();
	expect(cdp.evaluate).not.toHaveBeenCalled();
	expect(cdp.insertText).not.toHaveBeenCalled();
	expect(cdp.dispatchKeyEvent).not.toHaveBeenCalled();
}

test("CLI refuses a private term in the prompt file before reaching CDP", async () => {
	expect(await runSend(["send", "--trace"])).toEqual({
		exit: 1,
		verdict: {
			state: "failed", reason: "private_term_hit", hit_count: 1, term_indices: [2],
			screenshotPath: null, composer_left_text: false, cleared: false, visibility: null,
		},
	});
	expectNoCdp();
});

const digest = createHash("sha256").update(termsText).digest("hex");
const allowEntry = { caller: "fixture-caller", indices: [2], terms_sha256: digest, ticket: "fixture-2378" };

async function writeAllow(raw = JSON.stringify({ version: 1, entries: [allowEntry] }), mode = 0o600) {
	const directory = join(home, ".config/codex-ops");
	await mkdir(directory, { recursive: true });
	await writeFile(join(directory, "chat-send-allow.json"), raw, { mode });
}

test.each(["bound caller", "different caller", "changed digest", "additional hit"] as const)(
	"caller and exact term bytes determine approval: %s",
	async (scenario) => {
		await writeAllow();
		if (scenario === "different caller") vi.stubEnv("CODEX_OPS_CALLER", "different-caller");
		if (scenario === "changed digest") await writeFile(termsPath, `${termsText}\n`);
		if (scenario === "additional hit") await writeFile(promptPath, `${restrictedPrompt}fixture-decoy`);
		const { verdict } = await runSend();
		if (scenario === "bound caller") {
			expect(verdict.reason).toBe("renderer_zero_viewport");
			expect(cdp.attach).toHaveBeenCalledOnce();
		} else {
			expect(verdict).toMatchObject({
				reason: "private_term_hit", hit_count: 1, term_indices: [scenario === "additional hit" ? 1 : 2],
			});
			expectNoCdp();
		}
	},
);

test("a clean prompt reaches fake CDP without an allow file and uses the explicit terms path", async () => {
	const explicit = join(home, "explicit-terms.txt");
	await writeFile(explicit, termsText);
	await rm(termsPath);
	await writeFile(promptPath, "A clean synthetic prompt");
	vi.stubEnv("CODEX_OPS_PRIVATE_TERMS", explicit);
	const { verdict } = await runSend();
	expect(verdict.reason).toBe("renderer_zero_viewport");
	expect(cdp.attach).toHaveBeenCalledOnce();
});

test.each(["missing terms", "bad UTF-8", "directory terms", "symlink terms"] as const)(
	"unavailable terms fail closed with a clean prompt: %s",
	async (scenario) => {
		await writeFile(promptPath, "A clean synthetic prompt");
		await rm(termsPath);
		if (scenario === "bad UTF-8") await writeFile(termsPath, Buffer.from([0xff]));
		if (scenario === "directory terms") await mkdir(termsPath);
		if (scenario === "symlink terms") await symlink(promptPath, termsPath);
		expect((await runSend()).verdict.reason).toBe("private_terms_unavailable");
		expectNoCdp();
	},
);

test.each(["missing caller", "malformed JSON", "duplicate keys", "bad mode", "oversized", "out-of-range index"] as const)(
	"invalid authorization fails closed with a clean prompt: %s",
	async (scenario) => {
		await writeFile(promptPath, "A clean synthetic prompt");
		switch (scenario) {
			case "missing caller":
				vi.stubEnv("CODEX_OPS_CALLER", undefined);
				break;
			case "malformed JSON":
				await writeAllow("{");
				break;
			case "duplicate keys":
				await writeAllow('{"version":1,"version":1,"entries":[]}');
				break;
			case "bad mode":
				await writeAllow(undefined, 0o644);
				break;
			case "oversized":
				await writeAllow('{"version":1,"entries":[]}'.padEnd(4097));
				break;
			case "out-of-range index":
				await writeAllow(JSON.stringify({ version: 1, entries: [{ ...allowEntry, indices: [3] }] }));
				break;
		}
		expect((await runSend()).verdict.reason).toBe("allow_file_invalid");
		expectNoCdp();
	},
);

test.skipIf(process.platform !== "linux")("hub-send applies the gate after validating the inherited fixture lock", async () => {
	const directory = join(home, ".config/codex-ops");
	await mkdir(directory, { recursive: true });
	await writeFile(join(directory, "shared-chatgpt-tab.json"), JSON.stringify({
		port: 9333, tabId: "fixture-tab", chatgptPath: "/c/fixture",
		derpyPath: "/dots/01234567890123456789012345678901~01234567890123456789012345678901",
	}), { mode: 0o600 });
	const locks = join(home, ".local/state/codex-ops/comms");
	await mkdir(locks, { recursive: true });
	const key = createHash("sha256").update('[9333, "fixture-tab"]').digest("hex");
	const lock = await open(join(locks, `tab-${key}.lock`), "wx", 0o600);
	try {
		expect(spawnSync("flock", ["-x", "3"], { stdio: ["ignore", "ignore", "ignore", lock.fd] }).status).toBe(0);
		const { verdict } = await runSend([
			"hub-send", "--provider=chatgpt", "--tab=fixture-tab", "--endpoint=chatgpt", `--hub-lock-fd=${lock.fd}`,
		]);
		expect(verdict).toMatchObject({ reason: "private_term_hit", hit_count: 1, term_indices: [2] });
		expectNoCdp();
	} finally {
		await lock.close();
	}
});

test("case-insensitive matching treats regular-expression punctuation literally", async () => {
	await writeFile(termsPath, "Σ.fixture[0]");
	await writeFile(promptPath, "A synthetic example containing ς.FIXTURE[0].");
	expect((await runSend()).verdict).toMatchObject({
		reason: "private_term_hit", hit_count: 1, term_indices: [1],
	});
	expectNoCdp();
});
