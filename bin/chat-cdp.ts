#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { Command, CommanderError, Option } from "commander";
import { z } from "zod";
import { CHAT_EFFORTS, ChatCdpTargetChanged, type ChatEffort, readChat, readChatTurns, rescanChat, sendChat, waitChat, type ChatCdpProvider, type ChatTraceDetail, type ChatVisibility } from "../src/browser/actions/chatCdp.js";
import { ChatCdpCommandError, SUPERHUMAN_TASK, parseChatCdpPort, parseChatTarget, resolveChatCdpEndpoint, withChatCdpPage } from "../src/browser/actions/chatCdpAttach.js";

import { privateTermRefusal } from "../src/browser/actions/chatCdpPrivateTerms.js";
import { readSharedChatTab, sharedHubPath, type SharedEndpoint } from "../src/browser/actions/sharedChatTab.js";

const sent = z.object({
	state: z.literal("sent"),
	document: z.string().min(1),
	userKey: z.string().min(1),
	action: z.enum(["click", "enter"]),
	baselineAssistantKeys: z.array(z.string()),
	userText: z.string().min(1),
	attachmentName: z.string().regex(/^claude-brief-[A-Za-z0-9]+\.md$/).optional(),
	attachmentPasteHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
	attachmentPasteLines: z.number().int().positive().optional(),
	tabId: z.string().min(1),
	port: z.number().int().min(1).max(65_535),
	session: z.string().min(1).optional(),
	expectedPath: z.string().optional(),
	conversationPath: z.string().regex(/^\/(?:c|chat)\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/?$/i).optional(),
	provider: z.enum(["chatgpt", "claude"]).optional(),
});
const waitReceipt = z.discriminatedUnion("state", [
	sent,
	z.object({
		state: z.literal("uncertain"),
		reason: z.literal("send_unconfirmed"),
		provider: z.literal("superhuman"),
		document: z.string().min(1),
		taskId: z.string().uuid().nullable(),
		userText: z.string().min(1),
		baselineUserCount: z.number().int().nonnegative(),
		baselineLastAssistantKey: z.string().min(1).nullable(),
		tabId: z.string().min(1),
		port: z.number().int().min(1).max(65_535),
		session: z.string().min(1).optional(),
	}),
]);
const done = z.object({
	state: z.literal("done"),
	userKey: z.string().min(1),
	assistantKey: z.string().min(1),
	text: z.string().min(1),
});
const timing = {
	now: () => performance.now(),
	pause: (maxMs = 250) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(250, maxMs))),
};
async function readJson(path: string): Promise<unknown> {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch {
		throw new ChatCdpCommandError("invalid_receipt", "Expected a readable JSON receipt.");
	}
}

function traceSend(stage: string, visibility?: ChatVisibility, detail?: ChatTraceDetail): void {
	console.error(JSON.stringify({ stage, timestamp: new Date().toISOString(), visibility, ...detail }));
}

const portHelp = "loopback CDP port override (then CHAT_CDP_PORT, otherwise Agent Browser inventory for CHAT_CDP_SESSION, default chromiumq-2)";
const program = new Command().name("chat-cdp");
type SendOptions = {
	promptFile: string; model?: string; modelRestore?: boolean; effort: ChatEffort;
	effortRestore: boolean; target: string; tab?: string; port?: string; trace?: boolean;
	recoverZeroViewport?: boolean; provider?: ChatCdpProvider; endpoint?: SharedEndpoint; hubLockFd?: string; expectedPath?: string;
};

function validateExpectedPath(path: string | undefined, tabId: string | undefined) {
	if (path !== undefined && (!tabId || !/^\/(?!\/)[^?#\s\\]*$/.test(path)))
		throw new ChatCdpCommandError("invalid_target", "A guarded operation requires an exact tab ID and pathname.");
}

function configureSend(command: Command, hub: boolean) {
	if (hub) {
		command.requiredOption("--endpoint <endpoint>").requiredOption("--hub-lock-fd <fd>");
	} else {
		command.option("--expected-path <path>", "require this exact page path while sending")
			.option("--recover-zero-viewport", "reload the selected ChatGPT tab once if its viewport is zero and its composer is empty and idle");
	}
	return command
		.exitOverride()
		.option("--trace", "write timestamped send stages to stderr")
		.addOption(new Option("--effort <level>", "thinking effort").choices([...CHAT_EFFORTS]).default("current"))
		.option("--model <model>", "Claude.ai model alias or exact visible menu name")
		.option("--model-restore", "restore the prior Claude.ai model")
		.option("--effort-restore", "restore the prior thinking effort", true)
		.option("--no-effort-restore", "keep the requested thinking effort")
		.requiredOption("--prompt-file <file>", "UTF-8 prompt file")
		.addOption(new Option("--provider <provider>", "provider for current or new").choices(["chatgpt", "claude", "superhuman"]))
		.option("--target <target>", "current, new, a ChatGPT GPT URL, a Claude new/chat URL, or a Superhuman root/task target", "current")
		.option("--tab <id>", "existing chat page target ID")
		.option("--port <number>", portHelp)
		.action(async (options: SendOptions) => {
			const trace = options.trace ? traceSend : undefined;
			trace?.("validating");
			const binding = await readSharedChatTab();
			const target = parseChatTarget(options.target);
			validateExpectedPath(options.expectedPath, options.tab);
			if (options.expectedPath !== undefined && (target !== "current" || options.provider === "superhuman"))
				throw new ChatCdpCommandError("invalid_target", "Guarded send requires an existing ChatGPT or Claude target.");
			if (hub && (target !== "current" || options.provider !== "chatgpt"))
				throw new ChatCdpCommandError("invalid_target", "The hub uses the existing ChatGPT tab.");
			const { session, port } = await resolveChatCdpEndpoint(options);
			const expectedPath = hub ? await sharedHubPath(binding, {
				port, tabId: options.tab, endpoint: options.endpoint, lockFd: options.hubLockFd,
			}) : options.expectedPath;
			const refuseTabId = !hub && binding?.port === port ? binding.tabId : undefined;
			if (refuseTabId && refuseTabId === options.tab)
				throw new ChatCdpCommandError("shared_tab_owned_by_hub", "The communications hub owns the shared ChatGPT tab.");
			const prompt = await readFile(options.promptFile, "utf8").catch(() => {
				throw new ChatCdpCommandError("invalid_prompt", "Expected a readable prompt file.");
			});
			if (!prompt.trim()) throw new ChatCdpCommandError("invalid_prompt", "Prompt file is empty.");
			const refusal = await privateTermRefusal(prompt);
			if (refusal) {
				trace?.(refusal.reason);
				trace?.("failed");
				console.log(JSON.stringify({
					state: "failed",
					...refusal,
					screenshotPath: null,
					composer_left_text: false,
					cleared: false,
					visibility: null,
				}));
				process.exitCode = 1;
				return;
			}
			trace?.("attaching");
			const result = await withChatCdpPage(
				{
					port, target, tabId: options.tab, provider: options.provider ?? (options.expectedPath === undefined ? undefined : "chatgpt"), expectedPath, refuseTabId, guarded: options.expectedPath !== undefined,
					requireReady: true,
					rendererViewport: hub ? undefined : options.recoverZeroViewport ? "recover" : "check",
				},
				async (page, tabId) => {
					const receipt = await sendChat(page, prompt, {
						...timing,
						trace,
						model: options.model,
						modelRestore: options.modelRestore,
						effort: options.effort,
						effortRestore: options.effortRestore,
						onEffortSet: trace ? undefined : () => console.error(JSON.stringify({ state: "effort_set" })),
						onTyped: trace ? undefined : () => console.error(JSON.stringify({ state: "typed" })),
					});
					return {
						...receipt,
						tabId,
						port,
						session,
						expectedPath: (receipt.state === "sent" ? receipt.conversationPath : undefined) ?? options.expectedPath,
						...(options.expectedPath !== undefined && options.provider === "claude" && { provider: "claude" }),
					};
				},
			);
			console.log(JSON.stringify(result));
			if (result.state !== "sent") {
				const { reason, composer_mismatch, effort_predicate, paste_guard } = result;
				if (composer_mismatch || effort_predicate || paste_guard) {
					console.error(JSON.stringify({ reason, composer_mismatch, effort_predicate, paste_guard }));
				}
				process.exitCode = 1;
			}
		});
}

const sendCommand = configureSend(program.command("send"), false);
configureSend(program.command("hub-send", { hidden: true }), true);

program.command("hub-navigate", { hidden: true })
	.requiredOption("--endpoint <endpoint>")
	.requiredOption("--hub-lock-fd <fd>")
	.requiredOption("--tab <id>")
	.requiredOption("--port <number>")
	.action(async (options: { port: string; tab: string; endpoint: SharedEndpoint; hubLockFd: string }) => {
		const binding = await readSharedChatTab();
		const { port } = await resolveChatCdpEndpoint(options);
		const destination = await sharedHubPath(binding, {
			port, tabId: options.tab, endpoint: options.endpoint, lockFd: options.hubLockFd,
		});
		await withChatCdpPage(
			{ port, target: "current", tabId: options.tab, provider: "chatgpt", visibleDestination: destination },
			async () => undefined,
		);
		console.log(JSON.stringify({ state: "ready" }));
	});

program.command("wait")
	.option("--timeout-ms <ms>", "maximum reply wait in milliseconds")
	.option("--expected-path <path>", "require this exact page path while waiting")
	.option("--trace", "write timestamped wait stages to stderr")
	.option("--port <number>", portHelp)
	.requiredOption("--receipt <file>", "JSON receipt from send (uses its recorded session and checks the resolved port)")
	.action(async (options: { receipt: string; trace?: boolean; port?: string; expectedPath?: string; timeoutMs?: string }) => {
		const receipt = waitReceipt.parse(await readJson(options.receipt));
		const recordedPath = receipt.state === "sent" ? receipt.expectedPath : undefined;
		if (recordedPath !== undefined && options.expectedPath !== undefined && recordedPath !== options.expectedPath)
			throw new ChatCdpTargetChanged();
		if (receipt.state === "sent" && receipt.conversationPath !== undefined &&
			(receipt.conversationPath !== recordedPath ||
				!receipt.conversationPath.startsWith(receipt.provider === "claude" ? "/chat/" : "/c/")))
			throw new ChatCdpTargetChanged();
		const expectedPath = recordedPath ?? options.expectedPath;
		validateExpectedPath(expectedPath, receipt.tabId);
		const timeoutMs = options.timeoutMs === undefined ? undefined : Number(options.timeoutMs);
		if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000))
			throw new ChatCdpCommandError("invalid_receipt", "Wait timeout must be 1 to 600000 milliseconds.");
		const { port } = await resolveChatCdpEndpoint({ port: options.port, session: receipt.session });
		if (port !== receipt.port) {
			throw new ChatCdpCommandError("chat_cdp_receipt_port_mismatch", "The current CDP port differs from the receipt.");
		}
		const result = await withChatCdpPage({
			port, target: "current", tabId: receipt.tabId, expectedPath, guarded: expectedPath !== undefined,
			provider: receipt.provider ?? (expectedPath !== undefined ? "chatgpt" : undefined),
		},
			(page) => waitChat(page, receipt, {
				...timing,
				timeoutMs,
				trace: options.trace ? traceSend : undefined,
				onReplying: (assistantKey) => console.error(JSON.stringify({ state: "replying", assistantKey })),
			}));
		console.log(JSON.stringify(result));
		if (result.state !== "done") process.exitCode = 1;
	});

program.command("turns")
	.option("--trace", "write timestamped turns stages to stderr")
	.description("Read stable turns after a visible message ID in an existing tab")
	.requiredOption("--tab <id>", "existing chat page target ID")
	.option("--port <number>", portHelp)
	.option("--since <message-id>", "visible message ID, or latest to initialize")
	.option("--require-ready", "activate an exact ChatGPT or Go task target and wait for its composer before taking a send baseline")
	.option("--last <count>", "read up to 40 visible turns from an exact ChatGPT path (0 for status only)")
	.option("--expected-path <path>", "require this exact page path during the read")
	.addOption(
		new Option("--role <role>", "role of turns to return")
			.choices(["assistant", "user"])
	)
	.action(async (options: { tab: string; since?: string; role?: "assistant" | "user"; last?: string; trace?: boolean; port?: string; expectedPath?: string; requireReady?: boolean }) => {
		if (!options.tab.trim()) {
			throw new ChatCdpCommandError(
				"invalid_target",
				"Expected an existing chat page target ID.",
			);
		}
		if (options.requireReady && (!options.expectedPath || options.since !== "latest" || options.last !== undefined)) {
			throw new ChatCdpCommandError("invalid_target", "Pre-send readiness requires an exact path and the latest baseline.");
		}
		if (options.last !== undefined) {
			const count = Number(options.last);
			validateExpectedPath(options.expectedPath, options.tab);
			if (!options.expectedPath || options.since || options.role || !/^\d{1,2}$/.test(options.last) || count > 40)
				throw new ChatCdpCommandError("invalid_target", "A bounded read needs a path and a count from 0 to 40.");
			const { port } = await resolveChatCdpEndpoint(options);
			const snapshot = await withChatCdpPage({
				port, target: "current", tabId: options.tab, provider: "chatgpt",
				expectedPath: options.expectedPath, guarded: true,
			}, (page) => page.observe());
			const turns = [
				...snapshot.users.map((turn) => ({ ...turn, user: true })),
				...snapshot.assistants.map((turn) => ({ ...turn, user: false })),
			].sort((a, b) => a.position - b.position);
			console.log(JSON.stringify({
				state: snapshot.busy ? "busy" : "idle",
				composer_empty: snapshot.composer === "",
				articles: turns.length,
				last_turns: turns.slice(-4).map(({ user, text }) => ({ user, chars: Array.from(text).length })),
				turns: count ? turns.slice(-count).map(({ key, user, text, links }) => ({ key, user, text, links })) : [],
			}));
			return;
		}
		validateExpectedPath(options.expectedPath, options.tab);
		const { since, role } = options;
		const readyGoTask = options.requireReady && SUPERHUMAN_TASK.test(options.expectedPath ?? "");
		if (!since || !role) throw new ChatCdpCommandError("invalid_target", "Supply both --since and --role.");
		const { port } = await resolveChatCdpEndpoint(options);
		const result = await withChatCdpPage(
			{
				port, target: "current", tabId: options.tab, expectedPath: options.expectedPath,
				provider: readyGoTask ? "superhuman" : options.requireReady ? "chatgpt" : undefined,
				requireReady: options.requireReady, guarded: readyGoTask,
				rendererViewport: options.requireReady ? "check" : undefined,
			},
			(page) => readChatTurns(page, since, role, {
				...timing,
				trace: options.trace ? traceSend : undefined,
			}),
		);
		console.log(JSON.stringify(result));
		if ("state" in result) process.exitCode = 1;
	});

let rescanReloaded = false;
program.command("rescan")
	.description("Find the assistant reply bound to an expected ChatGPT prompt")
	.addOption(new Option("--provider <provider>", "provider").choices(["chatgpt"]).makeOptionMandatory())
	.requiredOption("--tab <port:targetId>", "exact loopback CDP target")
	.requiredOption("--expect-prompt-file <file>", "UTF-8 expected prompt")
	.option("--reload", "reload the selected page once before scanning")
	.action(async (options: { tab: string; expectPromptFile: string; reload?: boolean }) => {
		const target = /^(\d{1,5}):([A-Za-z0-9_-]+)$/.exec(options.tab);
		if (!target) throw new ChatCdpCommandError("invalid_target", "Expected --tab <port>:<targetId>.");
		const [, port, tabId] = target;
		const prompt = await readFile(options.expectPromptFile, "utf8").catch(() => {
			throw new ChatCdpCommandError("invalid_prompt", "Could not read the expected prompt.");
		});
		if (!prompt.trim()) throw new ChatCdpCommandError("invalid_prompt", "Expected a nonempty prompt.");
		const result = await withChatCdpPage(
			{ port: parseChatCdpPort(port), target: "current", tabId, provider: "chatgpt", guarded: true },
			async (page) => {
				const previous = options.reload ? await page.reload() : undefined;
				rescanReloaded = previous !== undefined;
				return rescanChat(page, prompt, previous);
			},
		);
		console.log(JSON.stringify({ reloaded: rescanReloaded, ...result }));
	});

program.command("read")
	.requiredOption("--receipt <file>", "JSON output from a completed wait")
	.action(async (options: { receipt: string }) => {
		process.stdout.write(readChat(done.parse(await readJson(options.receipt))));
	});

program.command("inspect")
	.description("Print visible turn roles, key attributes, and text-node counts")
	.option("--tab <id>", "existing chat page target ID")
	.option("--port <number>", portHelp)
	.action(async (options: { tab?: string; port?: string }) => {
		const { port } = await resolveChatCdpEndpoint(options);
		const result = await withChatCdpPage(
			{ port, target: "current", tabId: options.tab },
			(page) => page.inspect(),
		);
		console.log(JSON.stringify(result));
	});

program.command("inspect-attachment")
	.description("Inspect a synthetic attachment on an empty Claude new-chat tab")
	.addOption(new Option("--provider <provider>", "provider").choices(["claude"]).makeOptionMandatory())
	.addOption(new Option("--mode <mode>", "attachment diagnostic mode").choices(["paste", "upload"]).default("paste"))
	.requiredOption("--tab <id>", "full CDP page target ID")
	.requiredOption("--port <number>", portHelp)
	.action(async (options: { tab: string; port: string; provider: "claude"; mode: "paste" | "upload" }) => {
		if (!/^[A-Za-z0-9_-]+$/.test(options.tab)) {
			throw new ChatCdpCommandError("invalid_target", "Expected a full CDP page target ID.");
		}
		const { port } = await resolveChatCdpEndpoint(options);
		const binding = await readSharedChatTab();
		if (binding?.port === port && binding.tabId === options.tab) {
			throw new ChatCdpCommandError("shared_tab_owned_by_hub", "The communications hub owns the shared tab.");
		}
		const inspection = await withChatCdpPage(
			{ port, target: "current", tabId: options.tab, provider: options.provider, expectedPath: "/new", guarded: true },
			(page) => page.inspectAttachment(options.mode),
		);
		console.log(JSON.stringify(inspection));
		if (inspection.state === "failed") process.exitCode = 1;
	});

program.command("inspect-menu")
	.description("Read normalized Claude model menu roles and labels")
	.addOption(new Option("--provider <provider>", "provider").choices(["claude"]).makeOptionMandatory())
	.requiredOption("--tab <id>", "full CDP page target ID")
	.option("--port <number>", portHelp)
	.action(async (options: { tab: string; port?: string; provider: "claude" }) => {
		const { port } = await resolveChatCdpEndpoint(options);
		const items = await withChatCdpPage(
			{ port, target: "current", tabId: options.tab, provider: options.provider, activateForMenus: true },
			(page) => page.inspectMenu(),
		);
		console.log(JSON.stringify({ items }));
	});

program.command("inspect-effort")
	.description("Read ChatGPT effort popup structure and verify it closes")
	.addOption(new Option("--provider <provider>", "provider").choices(["chatgpt"]).makeOptionMandatory())
	.requiredOption("--tab <id>", "full CDP page target ID")
	.option("--port <number>", portHelp)
	.action(async (options: { tab: string; port?: string; provider: "chatgpt" }) => {
		if (!/^[A-Za-z0-9_-]+$/.test(options.tab))
			throw new ChatCdpCommandError("invalid_target", "Expected a full CDP page target ID.");
		const { port } = await resolveChatCdpEndpoint(options);
		const binding = await readSharedChatTab();
		const inspection = await withChatCdpPage(
			{
				port, target: "current", tabId: options.tab, provider: options.provider, activateForMenus: true,
				refuseTabId: binding?.port === port ? binding.tabId : undefined,
			},
			(page) => page.inspectEffort(),
		);
		console.log(JSON.stringify(inspection));
	});

program.command("inspect-state")
	.description("Read the model label and composer length without interacting with the tab")
	.addOption(new Option("--provider <provider>", "provider").choices(["chatgpt", "claude"]).makeOptionMandatory())
	.requiredOption("--tab <id>", "full CDP page target ID")
	.option("--port <number>", portHelp)
	.action(async (options: { tab: string; port?: string; provider: "chatgpt" | "claude" }) => {
		if (!/^[A-Za-z0-9_-]+$/.test(options.tab)) {
			throw new ChatCdpCommandError("invalid_target", "Expected a full CDP page target ID.");
		}
		const { port } = await resolveChatCdpEndpoint(options);
		const binding = await readSharedChatTab();
		if (binding?.port === port && binding.tabId === options.tab) {
			throw new ChatCdpCommandError("shared_tab_owned_by_hub", "The communications hub owns the shared tab.");
		}
		const result = await withChatCdpPage(
			{ port, target: "current", tabId: options.tab, provider: options.provider, inspectStateOnAttach: true },
			(page) => page.inspectState(),
		);
		console.log(JSON.stringify(result));
	});

try {
	await program.parseAsync();
} catch (error) {
	if (!(error instanceof CommanderError && error.exitCode === 0)) {
		const reason = error instanceof ChatCdpTargetChanged ? "target_changed" :
			error instanceof ChatCdpCommandError ? error.reason :
			error instanceof z.ZodError ? "invalid_receipt" : "operation_failed";
		const sendFailure = ["send", "hub-send"].includes(process.argv[2]);
		if (sendFailure && sendCommand.opts().trace) {
			traceSend(reason);
			traceSend("failed");
		}
		console.log(JSON.stringify(process.argv[2] === "rescan" ? { reloaded: rescanReloaded, bound: null, reason } : {
			state: "failed",
			reason,
			...(error instanceof ChatCdpCommandError && error.predicates && { predicates: error.predicates }),
			...(error instanceof ChatCdpCommandError && error.viewport && { viewport: error.viewport, message: error.message }),
			...((reason === "target_not_found" || reason === "shared_tab_owned_by_hub") &&
				error instanceof ChatCdpCommandError && { message: error.message }),
			screenshotPath: null,
			...(sendFailure && { composer_left_text: false, cleared: false, visibility: null }),
			...(process.argv[2] === "inspect-attachment" && {
				cleared: false, before: null, after: null, nodes: [], buttons: [], fileInputs: [],
				trace: {
					selectedInput: null, selectionReason: reason, setFileInputFiles: "not_attempted",
					events: null, addedNodes: [], alerts: [], observationMs: 0, cardText: [], stateChanges: [], tempFile: null,
				},
			}),
		}));
		process.exitCode = 1;
	}
}
