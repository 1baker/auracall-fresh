import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { expect, test, vi } from "vitest";
import {
	snapshotChat,
	chatReadiness,
	sendChat,
	waitChat,
	readChatTurns,
} from "../../src/browser/actions/chatCdp.js";

function element(root: ParentNode, selector: string): Element {
	const node = root.querySelector(selector);
	if (!node) throw Error(`Fixture element is missing: ${selector}`);
	return node;
}

function fixture(name: string) {
	const { document } = parseHTML(
		readFileSync(new URL(`../fixtures/chat-cdp/${name}.html`, import.meta.url), "utf8"),
	);
	const visible = (node: Element) => !node.closest("[hidden]");
	return { document, visible };
}

function chatGptTranscriptPair(key: string, state: string, user: string, assistant: string) {
	return `
		<div data-turn-key="${key}">
			<div data-talvt-turn-state="${state}">
				<div data-turn-transcript="live">
					<div data-transcript-key="user-message-${key}-0"><span class="sr-only">You said:</span><div class="group/user-message" data-accepted-prompt-id="${key}">${user}</div></div>
					<div data-transcript-key="assistant-message-0"><span class="sr-only">ChatGPT said:</span><div class="markdown"><span class="sr-only">ChatGPT said:</span>${assistant}</div></div>
				</div>
			</div>
		</div>`;
}

test("ChatGPT discovers both transcript roles with stable distinct IDs", () => {
	const { document } = parseHTML(`<main>${chatGptTranscriptPair("pair", "complete", "Question", "Answer")}</main>`);
	expect(snapshotChat(document, () => true, "document")).toMatchObject({
		busy: false,
		users: [{ key: "pair:user", position: 0, text: "Question" }],
		assistants: [{ key: "pair:assistant", position: 1, text: "Answer", complete: true }],
	});
});

test("ChatGPT transcript rows without content wrappers omit screen-reader labels without changing the DOM", () => {
	const { document } = parseHTML(`
		<div data-turn-key="pair" data-talvt-turn-state="complete">
			<div data-turn-transcript="live">
				<div data-transcript-key="user-message-pair-0"><span class="sr-only">You said:</span>Question</div>
				<div data-transcript-key="assistant-message-0"><span class="sr-only">ChatGPT said:</span>Answer</div>
			</div>
		</div>
	`);
	expect(snapshotChat(document, () => true, "document")).toMatchObject({
		users: [{ text: "Question" }],
		assistants: [{ text: "Answer" }],
	});
	expect(Array.from(document.querySelectorAll(".sr-only"), (node) => node.textContent)).toEqual([
		"You said:", "ChatGPT said:",
	]);
});

test("ChatGPT falls back to legacy role markup", () => {
	const { document } = parseHTML(`
		<article data-message-author-role="user" data-message-id="u">Question</article>
		<article data-message-author-role="assistant" data-message-id="a" data-message-status="finished_successfully">Answer</article>
	`);
	expect(snapshotChat(document, () => true, "document")).toMatchObject({
		users: [{ key: "u", text: "Question" }],
		assistants: [{ key: "a", text: "Answer", complete: true }],
	});
});

test.each([
	{ scenario: "fresh matching echo", echo: "  New   question ", sent: true },
	{ scenario: "fresh mismatching echo", echo: "Different question", sent: false },
	{ scenario: "stale matching echo", echo: null, sent: false },
])("ChatGPT transcript confirmation handles $scenario", async ({ echo, sent }) => {
	const { document } = parseHTML(`
		<main>${chatGptTranscriptPair("prior", "complete", "New question", "Previous answer")}</main>
		<form><div id="prompt-textarea" contenteditable="true"></div><button aria-label="Send"></button></form>
	`);
	const main = element(document, "main");
	const composer = element(document, "#prompt-textarea");
	const button = element(document, "button");
	const observe = async () => snapshotChat(document, () => true, "document");
	const page = {
		observe,
		type: async (prompt: string) => { composer.textContent = prompt; },
		dispatch: async () => {
			composer.textContent = "";
			if (echo !== null) main.insertAdjacentHTML("beforeend", chatGptTranscriptPair("new", "in_progress", echo, "Partial"));
		},
		screenshot: async () => "transcript-fixture.png",
	};
	let now = 0;
	const timing = {
		now: () => now,
		pause: async () => { now += 250; },
		timeoutMs: 1_500,
		stableMs: 250,
	};
	const result = await sendChat(page, "New question", timing);
	if (!sent) {
		expect(result).toMatchObject({
			state: "uncertain", reason: "send_unconfirmed",
			predicates: { prompt_matches: echo === null, fresh_user_echo: false },
		});
		return;
	}

	expect(result).toMatchObject({ state: "sent", userKey: "new:user", baselineAssistantKeys: ["prior:assistant"] });
	if (result.state !== "sent") throw Error("Expected confirmation");
	expect(await observe()).toMatchObject({
		busy: true,
		assistants: [
			{ key: "prior:assistant", complete: true },
			{ key: "new:assistant", complete: false },
		],
	});
	expect(await waitChat(page, result, timing)).toMatchObject({ state: "uncertain", reason: "wait_timeout" });

	const state = element(main, '[data-turn-key="new"] [data-talvt-turn-state]');
	state.setAttribute("data-talvt-turn-state", "complete");
	element(state, ".markdown").innerHTML = '<span class="sr-only">ChatGPT said:</span>Final answer';
	button.setAttribute("aria-label", "Stop");
	expect(await observe()).toMatchObject({ busy: true });
	button.setAttribute("aria-label", "Send");
	expect(await waitChat(page, result, timing)).toEqual({
		state: "done", userKey: "new:user", assistantKey: "new:assistant", text: "Final answer",
	});
	expect(await readChatTurns(page, "new:user", "assistant", timing)).toEqual({
		turns: [{ id: "new:assistant", role: "assistant", text: "Final answer", complete: true }],
		cursor: "new:assistant",
	});
});

const gradingHeader = "[from claude · fixture-request.123 · 0]";
const gradingLines = [
	"Synthetic grading text. ".repeat(80).trimEnd(),
	"More synthetic grading text. ".repeat(80).trimEnd(),
	"Final paragraph.",
].map((line) => `> ${line}`);
const gradingPrompt = `${gradingHeader}\n${gradingLines.join("\n")}`;
const gradingPrefix = `${gradingHeader}${gradingLines.join("\n")}`.slice(0, 2_600);

test.each([
	{ scenario: "matching collapsed prefix", prompt: gradingPrompt, echo: gradingPrefix, control: "button", sent: true },
	{ scenario: "different request ID", prompt: gradingPrompt, echo: gradingPrefix.replace(".123", ".456"), control: "button", sent: false },
	{ scenario: "diverging text", prompt: gradingPrompt, echo: gradingPrefix.replace("Synthetic", "Different"), control: "role", sent: false },
	{ scenario: "too short", prompt: gradingPrompt, echo: gradingPrefix.slice(0, 2_200), control: "button", sent: false },
	{ scenario: "short uncollapsed echo", prompt: "Short fixture prompt", echo: "Short fixture prompt", control: null, sent: true },
])("ChatGPT checks $scenario before confirming a transcript echo", async ({ prompt, echo, control, sent }) => {
	const { document } = parseHTML(`
		<main></main>
		<form><div id="prompt-textarea" contenteditable="true"></div><button aria-label="Send"></button></form>
	`);
	const main = element(document, "main");
	const composer = element(document, "#prompt-textarea");
	const observe = async () => snapshotChat(document, () => true, "document");
	const click = vi.fn();
	let now = 0;
	const timing = {
		now: () => now,
		pause: async () => { now += 250; },
		timeoutMs: 1_000,
		stableMs: 250,
	};
	const page = {
		observe,
		type: async (value: string) => {
			composer.replaceChildren(...value.split("\n").map((line) => {
				const paragraph = document.createElement("p");
				paragraph.textContent = line;
				return paragraph;
			}));
		},
		dispatch: async () => {
			composer.textContent = "";
			main.innerHTML = chatGptTranscriptPair("new", "complete", echo, "Final reply");
			if (!control) return;
			const toggle = document.createElement(control === "button" ? "button" : "span");
			if (control === "role") toggle.setAttribute("role", "button");
			toggle.textContent = "Show more";
			toggle.addEventListener("click", click);
			element(main, "[data-accepted-prompt-id]").append(toggle);
		},
		screenshot: async () => "transcript-fixture.png",
	};
	const result = await sendChat(page, prompt, timing);
	expect(result).toMatchObject(sent
		? { state: "sent", userKey: "new:user" }
		: { state: "uncertain", reason: "send_unconfirmed", predicates: { fresh_user_echo: false } });
	if (result.state === "sent") {
		expect(await waitChat(page, result, timing)).toMatchObject({ state: "done", text: "Final reply" });
	}
	if (control) {
		expect(element(main, "button, [role=button]").textContent).toBe("Show more");
	}
	expect(click).not.toHaveBeenCalled();
});

test("ChatGPT suggestion decoration leaves an otherwise empty composer empty", () => {
	const { document } = parseHTML(`
		<div id="prompt-textarea" class="ProseMirror" contenteditable="true">
			<p class="placeholder" data-placeholder="Write a message"><span class="ProseMirror-widget" contenteditable="false"><span>Suggested reply</span></span></p>
		</div>
	`);
	expect(snapshotChat(document, () => true, "document").composer).toBe("");
});

test("ChatGPT keeps typed text beside either kind of decoration and across paragraphs", () => {
	const { document } = parseHTML(
		'<div id="prompt-textarea" class="ProseMirror" contenteditable="true">' +
		'<p>Keep <span class="ProseMirror-widget">widget</span><strong>this</strong>' +
		'<span contenteditable="false"><span>decoration</span></span> draft.</p><p>Second line.</p></div>',
	);
	const composer = element(document, "#prompt-textarea");
	expect(snapshotChat(document, () => true, "document").composer).toBe("Keep this draft.\nSecond line.");
	expect(composer.querySelectorAll(".ProseMirror-widget, [contenteditable=false]")).toHaveLength(2);
});

test("ChatGPT observes the reported composer structure with a long quoted draft", () => {
	const { document } = parseHTML(`
		<main role="region" aria-label="Conversation"></main>
		<div data-virtualkeyboard><div data-composer-markdown>
			<form data-chatgpt-composer>
				<div class="ProseMirror" role="textbox" aria-label="Ask ChatGPT" contenteditable="true"></div>
				<button aria-label="Send">Send</button>
			</form>
		</div></div>
	`);
	const composer = element(document, ".ProseMirror");
	const paragraphs = Array.from({ length: 25 }, (_, index) =>
		`> Synthetic paragraph ${index}: ${"x".repeat(980)}`);
	for (const content of paragraphs) {
		const paragraph = document.createElement("p");
		paragraph.textContent = content;
		composer.append(paragraph);
	}
	const before = composer.outerHTML;
	const observed = snapshotChat(document, () => true, "fixture-document");
	expect(observed.composer).toBe(paragraphs.join("\n"));
	expect(composer.outerHTML).toBe(before);
});

test("ChatGPT treats the plain placeholder paragraph as empty", () => {
	const { document } = parseHTML(
		'<div id="prompt-textarea" class="ProseMirror" contenteditable="true">' +
		'<p class="placeholder" data-placeholder="Write a message"><br></p></div>',
	);
	expect(snapshotChat(document, () => true, "document").composer).toBe("");
});

test("Enter is issued once and sent requires both a fresh equal turn and an empty composer", async () => {
	const { document, visible } = fixture("current");
	const composer = element(document, '[role="textbox"]');
	const conversation = element(document, "main");
	let elapsed = 0;
	const dispatches: string[] = [];
	const chats = await sendChat(
		{
			observe: async () => snapshotChat(document, visible, "document"),
			type: async (text) => {
				composer.textContent = text;
			},
			dispatch: async (action) => {
				dispatches.push(action);
			},
			screenshot: async () => "unused.png",
		},
		"Reply OK",
		{
			now: () => elapsed,
			pause: async () => {
				elapsed += 250;
				if (elapsed === 250) {
					conversation.innerHTML =
						'<section data-turn-key="new"><div data-user-message-bubble="true">Reply OK</div></section>';
				}
				if (elapsed === 500) composer.textContent = "";
			},
		},
	);
	expect(dispatches).toEqual(["enter"]);
	expect(elapsed).toBe(500);
	expect(chats).toMatchObject({ state: "sent", userKey: "new", action: "enter" });
});

test("Derpy enables Send after typing and completes a new reply only after an idle stable interval", async () => {
	const { document, visible } = fixture("derpy");
	const composer = element(document, '[role="textbox"]');
	const button = element(document, "button");
	const conversation = element(document, '[role="region"]');
	const actions: string[] = [];
	const replying: string[] = [];
	let elapsed = 0;
	const page = {
		observe: async () => snapshotChat(document, visible, "derpy"),
		type: async (prompt: string) => {
			composer.textContent = prompt;
			button.removeAttribute("disabled");
		},
		dispatch: async (action: "click" | "enter") => {
			actions.push(action);
			composer.textContent = "";
			conversation.insertAdjacentHTML(
				"beforeend",
				'<article data-turn="user" data-message-id="u1">Hello</article>',
			);
		},
		screenshot: async () => "derpy.png",
	};
	const timing = {
		now: () => elapsed,
		pause: async () => {
			elapsed += 250;
		},
		timeoutMs: 1_000,
	};
	const result = await sendChat(page, "Hello", timing);
	expect(result).toMatchObject({ state: "sent", userKey: "u1" });
	expect(actions).toEqual(["click"]);
	if (result.state !== "sent") throw Error("Expected confirmation");
	button.setAttribute("aria-label", "Stop generating");
	conversation.insertAdjacentHTML(
		"beforeend",
		'<article data-turn="assistant" data-message-id="a1"><div class="markdown">First</div></article>',
	);
	const reply = await waitChat(page, result, {
		...timing,
		timeoutMs: 2_000,
		stableMs: 500,
		onReplying: (key) => replying.push(key),
		pause: async () => {
			await timing.pause();
			if (elapsed === 500) {
				const assistant = element(conversation, '[data-message-id="a1"]');
				element(assistant, ".markdown").textContent = "I got your message.";
				assistant.setAttribute("data-message-status", "finished_successfully");
				button.setAttribute("aria-label", "Send");
			}
		},
	});
	expect(reply).toEqual({
		state: "done",
		userKey: "u1",
		assistantKey: "a1",
		text: "I got your message.",
	});
	expect(replying).toEqual(["a1"]);
	expect(elapsed).toBe(1_000);
});

test("hidden duplicate composer does not displace the visible editor", async () => {
	const { document, visible } = fixture("hidden-duplicate");
	let elapsed = 0;
	let attempts = 0;
	const [hidden, visibleEditor] = document.querySelectorAll('[role="textbox"]');
	const result = await sendChat(
		{
			observe: async () => snapshotChat(document, visible, "duplicate"),
			type: async (text) => {
				visibleEditor.textContent = text;
			},
			dispatch: async () => {
				attempts++;
				visibleEditor.textContent = "";
			},
			screenshot: async () => "duplicate.png",
		},
		"Same prompt",
		{
			now: () => elapsed,
			pause: async () => {
				elapsed += 250;
			},
			timeoutMs: 500,
		},
	);
	expect(result).toEqual({
		state: "uncertain",
		reason: "send_unconfirmed",
		screenshotPath: "duplicate.png",
		predicates: {
			visibility_state: "visible",
			composer_present: true,
			composer_empty: true,
			target_ready: true,
			document_matches: true,
			user_turn_count_increased: false,
			prompt_matches: false,
			fresh_user_echo: false,
			new_user_count_admissible: true,
			conversation_mode_matches: true,
			confirmation_within_deadline: true,
		},
		composer_left_text: false,
		cleared: false,
		visibility: "visible",
	});
	expect(hidden.textContent).toBe("Hidden draft");
	expect(attempts).toBe(1);
});

test("stale hidden selectors never cause a write to an unrelated editor", async () => {
	const { document, visible } = fixture("stale");
	const unexpected = async () => {
		throw Error("Unexpected write");
	};
	const result = await sendChat(
		{
			observe: async () => snapshotChat(document, visible, "stale"),
			type: unexpected,
			dispatch: unexpected,
			screenshot: async () => "stale.png",
		},
		"Hello",
	);
	expect(result).toEqual({
		state: "failed",
		reason: "composer_unavailable",
		screenshotPath: "stale.png",
		composer_left_text: false,
		cleared: false,
		visibility: "visible",
	});
});

test("a dispatch error stays uncertain and never invokes the other action", async () => {
	const { document, visible } = fixture("derpy");
	const button = element(document, "button");
	button.removeAttribute("disabled");
	const attempts: string[] = [];
	let elapsed = 0;
	let clears = 0;
	const result = await sendChat(
		{
			observe: async () => snapshotChat(document, visible, "dispatch"),
			type: async (text) => {
				element(document, '[role="textbox"]').textContent = text;
			},
			dispatch: async (action) => {
				attempts.push(action);
				throw Error("Lost acknowledgement");
			},
			clearPrompt: async () => {
				clears++;
				return true;
			},
			screenshot: async () => "dispatch.png",
		},
		"Hello",
		{
			now: () => elapsed,
			pause: async () => {
				elapsed += 250;
			},
			timeoutMs: 250,
		},
	);
	expect(attempts).toEqual(["click"]);
	expect(clears).toBe(0);
	expect(result).toMatchObject({
		state: "uncertain",
		screenshotPath: "dispatch.png",
		composer_left_text: true,
		cleared: false,
		visibility: "visible",
	});
});

test("a matching echo proves the send even when dispatch acknowledgement is lost", async () => {
	const { document, visible } = fixture("current");
	const composer = element(document, '[role="textbox"]');
	const conversation = element(document, "main");
	let attempts = 0;
	let elapsed = 0;
	const result = await sendChat(
		{
			observe: async () => snapshotChat(document, visible, "ack"),
			type: async (text) => {
				composer.textContent = text;
			},
			dispatch: async () => {
				attempts++;
				composer.textContent = "";
				conversation.innerHTML =
					'<section data-turn-key="u"><div data-user-message-bubble="true">Hello</div></section>';
				throw Error("Lost acknowledgement");
			},
			screenshot: async () => "ack.png",
		},
		"Hello",
		{
			now: () => elapsed,
			pause: async () => {
				elapsed += 250;
			},
			timeoutMs: 250,
		},
	);
	expect(result).toMatchObject({ state: "sent", userKey: "u" });
	expect(attempts).toBe(1);
});

test("an old equal prompt cannot qualify as a new send after the composer clears", async () => {
	const { document, visible } = fixture("current");
	const composer = element(document, '[role="textbox"]');
	element(document, "main").innerHTML =
		'<section data-turn-key="old"><div data-user-message-bubble="true">Repeated</div></section>';
	let elapsed = 0;
	const result = await sendChat(
		{
			observe: async () => snapshotChat(document, visible, "old"),
			type: async (text) => {
				composer.textContent = text;
			},
			dispatch: async () => {
				composer.textContent = "";
			},
			screenshot: async () => "old.png",
		},
		"Repeated",
		{
			now: () => elapsed,
			pause: async () => {
				elapsed += 250;
			},
			timeoutMs: 500,
		},
	);
	expect(result).toMatchObject({
		state: "uncertain",
		reason: "send_unconfirmed",
		predicates: { prompt_matches: true, fresh_user_echo: false },
		screenshotPath: "old.png",
		composer_left_text: false,
		cleared: false,
		visibility: "visible",
	});
});

test("current turn state and response body prove done without legacy role or Stop test IDs", async () => {
	const { document, visible } = fixture("current");
	const composer = element(document, '[role="textbox"]');
	const conversation = element(document, "main");
	let elapsed = 0;
	const timing = {
		now: () => elapsed,
		pause: async () => {
			elapsed += 250;
		},
		timeoutMs: 1_500,
	};
	const page = {
		observe: async () => snapshotChat(document, visible, "current"),
		type: async (text: string) => {
			composer.textContent = text;
		},
		dispatch: async () => {
			composer.textContent = "";
			conversation.innerHTML =
				'<section data-turn-key="u"><div data-user-message-bubble="true">Reply OK</div><div data-talvt-turn-state="running"><div data-response-body="a">OK</div></div></section>';
		},
		screenshot: async () => "current.png",
	};
	const sent = await sendChat(page, "Reply OK", timing);
	if (sent.state !== "sent") throw Error("Expected confirmation");
	const result = await waitChat(page, sent, {
		...timing,
		stableMs: 500,
		pause: async () => {
			await timing.pause();
			if (elapsed === 500)
				element(conversation, "[data-talvt-turn-state]").setAttribute(
					"data-talvt-turn-state",
					"complete",
				);
		},
	});
	expect(result).toEqual({ state: "done", userKey: "u", assistantKey: "a", text: "OK" });
	expect(elapsed).toBe(1_000);
});

test("a streaming assistant with the user's shared key can settle with its own message key", async () => {
	const { document, visible } = fixture("shared-turn-key");
	const composer = element(document, '[role="textbox"]');
	const conversation = element(document, "main");
	let elapsed = 0;
	const replying: string[] = [];
	const timing = {
		now: () => elapsed,
		pause: async () => {
			elapsed += 250;
		},
		timeoutMs: 1_500,
	};
	const page = {
		observe: async () => snapshotChat(document, visible, "shared-turn"),
		type: async (text: string) => {
			composer.textContent = text;
		},
		dispatch: async () => {
			composer.textContent = "";
			element(conversation, "[data-turn-key]").removeAttribute("hidden");
		},
		screenshot: async () => "shared.png",
	};
	const sent = await sendChat(page, "Reply OK", timing);
	if (sent.state !== "sent") throw Error("Expected confirmation");
	const result = await waitChat(page, sent, {
		...timing,
		stableMs: 500,
		onReplying: (key) => replying.push(key),
		pause: async () => {
			await timing.pause();
			if (elapsed === 500) {
				element(conversation, '[data-turn="assistant"]').setAttribute(
					"data-response-body",
					"settling-id",
				);
				element(conversation, "[data-talvt-turn-state]").setAttribute(
					"data-talvt-turn-state",
					"complete",
				);
			}
			if (elapsed === 750) {
				element(conversation, '[data-turn="assistant"]').setAttribute(
					"data-response-body",
					"assistant-id",
				);
			}
		},
	});
	expect(result).toEqual({
		state: "done",
		userKey: "shared",
		assistantKey: "assistant-id",
		text: "OK",
	});
	expect(replying).toHaveLength(1);
	expect(replying[0]).not.toBe("shared");
	expect(elapsed).toBe(1_250);
});

test("Derpy confirms the send and completes the sender-labelled reply even when both share an ID", async () => {
	const { document, visible } = fixture("derpy-sender");
	const composer = element(document, '[role="textbox"]');
	const button = element(document, "button");
	let elapsed = 0;
	let dispatches = 0;
	const timing = {
		now: () => elapsed,
		pause: async () => {
			elapsed += 250;
		},
		timeoutMs: 1_500,
	};
	const page = {
		observe: async () => snapshotChat(document, visible, "derpy-sender", true),
		type: async (text: string) => {
			composer.textContent = text;
		},
		dispatch: async () => {
			dispatches++;
			composer.textContent = "";
			button.setAttribute("aria-label", "Stop generating");
			element(document, '[aria-describedby="fixture-user-sender"]').removeAttribute("hidden");
		},
		screenshot: async () => "derpy-sender.png",
	};
	const sent = await sendChat(page, "Reply OK", timing);
	expect(sent.state).toBe("sent");
	expect(dispatches).toBe(1);
	if (sent.state !== "sent") throw Error("Expected confirmation");
	const result = await waitChat(page, sent, {
		...timing,
		stableMs: 500,
		pause: async () => {
			await timing.pause();
			if (elapsed === 250)
				element(document, '[aria-describedby="fixture-assistant-sender"]').removeAttribute(
					"hidden",
				);
			if (elapsed === 750) button.setAttribute("aria-label", "Send");
		},
	});
	expect(result).toMatchObject({ state: "done", userKey: sent.userKey, text: "OK" });
	expect(result).toHaveProperty("assistantKey", `assistant:${sent.userKey}`);
	expect(elapsed).toBe(1_250);
});

test("a stuck page observation cannot keep wait open past its hard deadline", async () => {
	const result = await waitChat(
		{
			observe: () => new Promise(() => {}),
			type: async () => {},
			dispatch: async () => {},
			screenshot: () => new Promise(() => {}),
		},
		{
			state: "sent",
			document: "stuck",
			userKey: "u",
			action: "enter",
			baselineAssistantKeys: [],
			userText: "Hi",
		},
		{
			now: () => performance.now(),
			pause: async () => {},
			timeoutMs: 20,
		},
	);
	expect(result).toEqual({ state: "uncertain", reason: "wait_timeout", screenshotPath: null });
});

test("Derpy tracks the newest exact user and permanent assistant IDs through virtualized list changes", async () => {
	const { document, visible } = fixture("derpy-virtualized");
	const composer = element(document, '[role="textbox"]');
	const button = element(document, "button");
	const userKey = "fixture~dot~CalpicoMessage~Sentinel_a1";
	const assistantKey = "fixture~dot~CalpicoMessage~Sentinel_a2";
	const user = element(document, `[data-message-id="${userKey}"]`);
	const assistant = element(document, `[data-message-id="${assistantKey}"]`);
	let elapsed = 0;
	let dispatches = 0;
	const timing = {
		now: () => elapsed,
		pause: async () => {
			elapsed += 250;
			if (elapsed === 250) {
				element(document, '[data-message-id="previous"]').remove();
				user.removeAttribute("hidden");
			}
		},
		timeoutMs: 2_000,
	};
	const page = {
		observe: async () => snapshotChat(document, visible, "virtualized", true),
		type: async (text: string) => {
			composer.textContent = text;
			element(document, '[data-message-id="old-unmounted"]').remove();
		},
		dispatch: async () => {
			dispatches++;
			composer.textContent = "";
			element(document, '[data-message-id="old-remounted"]').removeAttribute("hidden");
			button.setAttribute("aria-label", "Stop generating");
		},
		screenshot: async () => "virtualized.png",
	};
	const sent = await sendChat(page, "Reply OK", timing);
	expect(sent).toMatchObject({ state: "sent", userKey });
	expect(dispatches).toBe(1);
	expect(elapsed).toBe(250);
	elapsed = 0;
	if (sent.state !== "sent") throw Error("Expected confirmation");
	const result = await waitChat(page, sent, {
		...timing,
		stableMs: 500,
		pause: async () => {
			elapsed += 250;
			if (elapsed === 250) assistant.removeAttribute("hidden");
			if (elapsed === 500) user.setAttribute("hidden", "");
			if (elapsed === 750) {
				element(document, '[data-message-id="previous-assistant"]').remove();
				user.removeAttribute("hidden");
				button.remove();
			}
		},
	});
	expect(result).toMatchObject({ state: "done", assistantKey, userKey, text: "OK" });
	expect(elapsed).toBe(1_250);
});

test("turns returns both stable Derpy replies in DOM order after a visible user cursor", async () => {
	const { document, visible } = fixture("derpy-turns");
	let elapsed = 0;
	const result = await readChatTurns(
		{ observe: async () => snapshotChat(document, visible, "derpy", true) },
		"cursor",
		"assistant",
		{
			now: () => elapsed,
			pause: async () => {
				elapsed += 250;
			},
		},
	);
	expect(result).toEqual({
		turns: [
			{
				id: "first",
				role: "assistant",
				text: "First paragraph.\nSecond paragraph.",
				complete: true,
			},
			{ id: "second", role: "assistant", text: "Second reply.", complete: true },
		],
		cursor: "second",
	});
	expect(elapsed).toBe(5_000);
});

test("turns starts a full stability interval after the Derpy UI goes idle and text stops changing", async () => {
	const { document, visible } = fixture("derpy-turns");
	const reply = element(document, '[data-message-id="second"]');
	const button = element(document, "button");
	button.setAttribute("aria-label", "Stop generating");
	reply.textContent = "Streaming";
	let elapsed = 0;
	const result = await readChatTurns(
		{ observe: async () => snapshotChat(document, visible, "derpy", true) },
		"first",
		"assistant",
		{
			now: () => elapsed,
			pause: async () => {
				elapsed += 250;
				if (elapsed === 6_000) button.setAttribute("aria-label", "Send");
				if (elapsed === 8_000) reply.textContent = "Final reply";
			},
		},
	);
	expect(result).toEqual({
		turns: [{ id: "second", role: "assistant", text: "Final reply", complete: true }],
		cursor: "second",
	});
	expect(elapsed).toBe(13_000);
});

test("turns stops before an incomplete assistant turn, even if a later turn is complete", async () => {
	const { document, visible } = fixture("current");
	element(document, "main").innerHTML = `
		<section data-turn-key="cursor"><div data-user-message-bubble="true">Old question</div></section>
		<section data-talvt-turn-state="complete"><div data-response-body="first">First reply</div></section>
		<section><div data-response-body="partial">Still typing</div></section>
		<section data-talvt-turn-state="complete"><div data-response-body="later">Later reply</div></section>
	`;
	const page = { observe: async () => snapshotChat(document, visible, "chatgpt") };
	let elapsed = 0;
	const timing = {
		now: () => elapsed,
		pause: async () => {
			elapsed += 250;
		},
	};
	await expect(readChatTurns(page, "cursor", "assistant", timing)).resolves.toEqual({
		turns: [{ id: "first", role: "assistant", text: "First reply", complete: true }],
		cursor: "first",
	});
	await expect(readChatTurns(page, "first", "assistant", timing)).resolves.toEqual({
		turns: [],
		cursor: "first",
	});
});

test("turns fails at 30 seconds even while an observation is stalled", async () => {
	vi.useFakeTimers();
	try {
		const observe = vi.fn(() => new Promise<never>(() => {}));
		const finished = vi.fn();
		const result = readChatTurns({ observe }, "cursor", "assistant", {
			now: () => Date.now(),
			pause: async () => {},
			timeoutMs: 60_000,
		}).then(finished);

		await vi.advanceTimersByTimeAsync(29_999);
		expect(observe).toHaveBeenCalledOnce();
		expect(finished).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(finished).toHaveBeenCalledExactlyOnceWith({
			state: "failed", reason: "wait_timeout",
		});
		await result;
	} finally {
		vi.useRealTimers();
	}
});

test.each(["hidden", "unmounted"])("turns fails closed if the cursor is %s", async (since) => {
	const { document, visible } = fixture("derpy-turns");
	await expect(
		readChatTurns(
			{ observe: async () => snapshotChat(document, visible, "derpy", true) },
			since,
			"assistant",
		),
	).resolves.toMatchObject({
		state: "failed",
		reason: "cursor_unavailable",
		predicates: { cursor_present: false, visibility_state: "visible" },
	});
});

test("latest starts at the newest visible turn of either role without returning history", async () => {
	const { document, visible } = fixture("derpy-turns");
	element(document, '[data-message-id="second"]').setAttribute("hidden", "");
	await expect(
		readChatTurns(
			{ observe: async () => snapshotChat(document, visible, "derpy", true) },
			"latest",
			"assistant",
		),
	).resolves.toEqual({ turns: [], cursor: "intervening" });
});

test("turns fails closed if the attached document changes during stability sampling", async () => {
	const { document, visible } = fixture("derpy-turns");
	let elapsed = 0;
	await expect(
		readChatTurns(
			{ observe: async () => snapshotChat(document, visible, String(elapsed), true) },
			"cursor",
			"assistant",
			{
				now: () => elapsed,
				pause: async () => {
					elapsed += 250;
				},
			},
		),
	).resolves.toEqual({ state: "failed", reason: "target_changed" });
});

test.each([
	"visible",
	"hidden",
])("Derpy readiness times out and clears its unattempted prompt in a %s page", async (visibility) => {
	const { document, visible } = fixture("derpy-sender");
	const composer = element(document, '[role="textbox"]');
	Object.defineProperty(document, "visibilityState", { value: visibility });
	const send = element(document, "button");
	if (visibility === "hidden") send.remove();
	else send.setAttribute("disabled", "");
	let elapsed = 0;
	let dispatches = 0;
	const trace = vi.fn();
	const result = await sendChat(
		{
			observe: async () => snapshotChat(document, visible, "derpy", true),
			type: async (text) => {
				composer.textContent = text;
			},
			clearPrompt: async (prompt: string) => {
				if (composer.textContent !== prompt) return false;
				composer.textContent = "";
				return true;
			},
			dispatch: async () => {
				dispatches++;
			},
			screenshot: async () => "fixture.png",
		},
		"Reply OK",
		{
			now: () => elapsed,
			trace,
			pause: async () => {
				elapsed += 250;
			},
		},
	);
	expect(result).toMatchObject({
		state: "failed",
		reason: "send_not_ready",
		composer_left_text: false,
		cleared: true,
		visibility,
	});
	expect(trace).toHaveBeenCalledWith("failed", visibility);
	expect(elapsed).toBe(30_000);
	expect(dispatches).toBe(0);
	expect(composer.textContent).toBe("");
});

test.each([
	3_000, 29_750,
])("send after a completed Derpy reply waits %i ms for the enabled control", async (delay) => {
	const { document, visible } = fixture("derpy-sender");
	const composer = element(document, '[role="textbox"]');
	const button = element(document, "button");
	const priorUser = element(document, '[aria-describedby="fixture-user-sender"]');
	const priorAssistant = element(document, '[aria-describedby="fixture-assistant-sender"]');
	priorUser.removeAttribute("hidden");
	priorAssistant.removeAttribute("hidden");
	button.setAttribute("disabled", "");
	const observe = async () => snapshotChat(document, visible, "derpy", true);
	const prior = await observe();
	let elapsed = 0;
	const timing = {
		now: () => elapsed,
		pause: async () => {
			elapsed += 250;
		},
		stableMs: 500,
	};
	const actions: string[] = [];
	const stages: string[] = [];
	const page = {
		observe,
		type: async (text: string) => {
			composer.textContent = text;
		},
		dispatch: async (action: "click" | "enter") => {
			actions.push(action);
			composer.textContent = "";
			const next = priorUser.cloneNode(true) as Element;
			next.setAttribute("data-message-id", "new-user-id");
			element(next, "[data-fit-line]").textContent = "Follow-up";
			priorAssistant.after(next);
		},
		screenshot: async () => "fixture.png",
	};
	const previous = await waitChat(
		page,
		{
			state: "sent",
			document: prior.document,
			userKey: prior.users[0].key,
			action: "click",
			userText: "Reply OK",
			baselineAssistantKeys: [],
		},
		timing,
	);
	expect(previous.state).toBe("done");

	const doneAt = elapsed;
	const sent = await sendChat(page, "Follow-up", {
		...timing,
		pause: async () => {
			await timing.pause();
			if (delay > 8_000 && elapsed - doneAt === 1_000) button.remove();
			if (elapsed - doneAt === delay) {
				button.removeAttribute("disabled");
				composer.parentElement?.append(button);
			}
		},
		trace: (stage) => stages.push(stage),
	});
	expect(sent).toMatchObject({ state: "sent", action: "click" });
	expect(actions).toEqual(["click"]);
	expect(elapsed - doneAt).toBe(delay);
	expect(stages).toEqual([
		"observing",
		"typing",
		"typed",
		"waiting_for_send",
		"send_ready",
		"dispatch_started",
		"dispatch_acknowledged",
		"confirming",
		"sent",
	]);
});

test("Claude recognizes the empty composer and waits for the Send control to enable", () => {
	const { document, visible } = fixture("claude-composer");
	Object.defineProperty(document, "visibilityState", { value: "hidden" });
	expect(snapshotChat(document, visible, "document", false, "claude")).toMatchObject({
		composer: "",
		action: null,
		visibility: "hidden",
	});
	element(document, '[data-testid="chat-input"] p').textContent = "Fixture prompt";
	element(document, '[data-testid="chat-input-send"]').removeAttribute("disabled");
	expect(snapshotChat(document, visible, "document", false, "claude")).toMatchObject({
		composer: "Fixture prompt",
		action: "click",
	});
});

test.each([
	{ scenario: "a matching echo and blank paragraphs", draft: "", echo: "Fixture prompt", state: "sent" },
	{ scenario: "a matching echo and an unsent draft", draft: "Unsent draft", echo: "Fixture prompt", state: "uncertain" },
	{ scenario: "a different echo and blank paragraphs", draft: "", echo: "Different prompt", state: "uncertain" },
])("Claude send confirmation during thinking with $scenario yields $state", async ({ draft, echo, state }) => {
	const { document, visible } = fixture("claude-composer");
	const editor = element(document, '[data-testid="chat-input"]');
	const button = element(document, '[data-testid="chat-input-send"]');
	const transcript = element(document, '[data-testid="pane-scroller"]');
	const observe = async () => snapshotChat(document, visible, "document", false, "claude");
	const userKey = "10000000-0000-4000-8000-000000000001";
	const dispatch = vi.fn(async () => {
		editor.innerHTML = `<p>${draft || "<br>"}</p><p><br></p>`;
		button.setAttribute("disabled", "");
		transcript.innerHTML = `
			<article data-transcript-row="true" data-perf-row="human" data-of="${userKey}">
				<div data-testid="user-message"><p>${echo}</p></div>
			</article>
			<article data-transcript-row="true" data-perf-row="assistant" data-of="20000000-0000-4000-8000-000000000002">
				<div data-testid="assistant-message" data-is-streaming="true" data-turn-key="${userKey}-hub">
					<button>Reviewing…</button>
				</div>
			</article>`;
	});
	let elapsed = 0;
	const result = await sendChat({
		observe,
		type: async (text) => {
			element(editor, "p").textContent = text;
			button.removeAttribute("disabled");
		},
		dispatch,
		screenshot: async () => "fixture.png",
	}, "Fixture prompt", {
		now: () => elapsed,
		pause: async () => { elapsed += 100; },
		timeoutMs: 300,
	});

	expect(dispatch).toHaveBeenCalledTimes(1);
	expect(await observe()).toMatchObject({
		composer: `${draft}\n`,
		users: [{ key: userKey, text: echo }],
		busy: true,
	});
	expect(result).toMatchObject(state === "sent"
		? { state, userKey, baselineAssistantKeys: [] }
		: { state, reason: "send_unconfirmed" });
});

test.each([
	{
		scenario: "a same-size window with a fresh key",
		previousKey: "previous-user",
		prompt: "SYNTHETIC_1\n\nSYNTHETIC_2\nSYNTHETIC_3\n\nSYNTHETIC_4\nSYNTHETIC_5\n\nSYNTHETIC_6",
		state: "sent",
		countIncreased: false,
	},
	{
		scenario: "a fresh turn with nested rendered quotes",
		previousKey: null,
		prompt: "SYNTHETIC_1\n\n| SYNTHETIC_2\n| SYNTHETIC_3\n| > SYNTHETIC_4\n| SYNTHETIC_5\n| > SYNTHETIC_6",
		state: "sent",
		countIncreased: true,
	},
	{
		scenario: "no new turn despite a matching prior echo",
		previousKey: "SYNTHETIC_ID",
		prompt: "SYNTHETIC_1\n\nSYNTHETIC_2\nSYNTHETIC_3\n\nSYNTHETIC_4\nSYNTHETIC_5\n\nSYNTHETIC_6",
		state: "uncertain",
		countIncreased: false,
	},
])("Claude confirms send with $scenario as $state", async ({ previousKey, prompt, state, countIncreased }) => {
	const { document, visible } = fixture("claude-composer");
	const editor = element(document, '[data-testid="chat-input"]');
	const button = element(document, '[data-testid="chat-input-send"]');
	const transcript = element(document, '[data-testid="pane-scroller"]');
	// PM-scrubbed human transcript row from smoke 5 (#2155, amendment v2).
	const capturedRow = readFileSync(new URL("./fixtures/claude-user-turn-2026-12-14.html", import.meta.url), "utf8");
	if (previousKey) transcript.innerHTML = capturedRow.replace("SYNTHETIC_ID", previousKey);
	const observe = async () => snapshotChat(document, visible, "document", false, "claude");
	let elapsed = 0;
	const dispatch = vi.fn(async () => {
		editor.innerHTML = "<p><br></p><p><br></p>";
		button.setAttribute("disabled", "");
		transcript.innerHTML = capturedRow;
	});
	const result = await sendChat({
		observe,
		type: async (text) => {
			element(editor, "p").textContent = text;
			button.removeAttribute("disabled");
		},
		dispatch,
		screenshot: async () => "fixture.png",
	}, prompt, {
		now: () => elapsed,
		pause: async () => { elapsed += 100; },
		timeoutMs: 300,
	});

	expect(dispatch).toHaveBeenCalledTimes(1);
	expect(result).toMatchObject({
		state,
		...(state === "sent" ? { userKey: "SYNTHETIC_ID" } : { reason: "send_unconfirmed" }),
		predicates: {
			user_turn_count_increased: countIncreased,
			prompt_matches: true,
			fresh_user_echo: state === "sent",
		},
	});
});

test("Claude waits for the paired assistant to finish streaming and the idle Send control to return", async () => {
	const { document, visible } = fixture("claude-conversation");
	const userKey = "10000000-0000-4000-8000-000000000001";
	const assistantKey = "20000000-0000-4000-8000-000000000002";
	const assistant = element(document, '[data-testid="assistant-message"]');
	const pane = element(document, '[data-testid="primary-pane"]');
	const page = {
		observe: async () => snapshotChat(document, visible, "document", false, "claude"),
		type: vi.fn(),
		dispatch: vi.fn(),
		screenshot: vi.fn(),
	};
	const text = "Fixture reply\nSecond paragraph";
	expect(await page.observe()).toMatchObject({
		busy: true,
		assistants: [{ key: assistantKey, complete: false }],
	});
	let elapsed = 0;
	const reply = await waitChat(
		page,
		{ state: "sent", document: "document", userKey, userText: "Fixture prompt", action: "click", baselineAssistantKeys: [] },
		{
			now: () => elapsed,
			timeoutMs: 5000,
			stableMs: 100,
			pause: async () => {
				elapsed += 100;
				if (elapsed === 200) {
					assistant.setAttribute("data-is-streaming", "false");
					assistant.closest("article")?.setAttribute("data-perf-row-streaming", "false");
				}
				if (elapsed === 400) {
					assistant.setAttribute("data-turn-key", "another-user-hub");
					pane.insertAdjacentHTML("beforeend", '<button data-testid="chat-input-send" disabled></button>');
				}
				if (elapsed === 700) assistant.setAttribute("data-turn-key", `${userKey}-hub`);
			},
		},
	);
	expect(elapsed).toBe(800);
	expect(reply).toEqual({ state: "done", text, userKey, assistantKey });
	const turns = await readChatTurns(page, userKey, "assistant", {
		now: () => elapsed,
		stableMs: 100,
		pause: async () => { elapsed += 100; },
	});
	expect(turns).toEqual({
		cursor: assistantKey,
		turns: [{ id: assistantKey, role: "assistant", text, complete: true }],
	});
});

test.each([
	{ scenario: "complete", streaming: false, busy: false, disabled: true, expected: {
		cursor: "fixture-assistant",
		turns: [{ id: "fixture-assistant", role: "assistant", text: "Fixture answer", complete: true }],
	} },
	{ scenario: "streaming", streaming: true, busy: false, disabled: true, expected: {
		state: "failed", reason: "wait_timeout",
	} },
	{ scenario: "busy", streaming: false, busy: true, disabled: true, expected: {
		state: "failed", reason: "wait_timeout",
	} },
	{ scenario: "hidden but enabled Send", streaming: false, busy: false, disabled: false, expected: {
		cursor: "fixture-user", turns: [],
	} },
])("Claude reads only a completed idle reply with hidden Send ($scenario)", async ({
	streaming, busy, disabled, expected,
}) => {
	const { document } = parseHTML(`
		<main>
			<div data-testid="pane-scroller"></div>
			<article data-transcript-row="true" data-perf-row="human" data-of="fixture-user">
				<div data-testid="user-message"><p>Fixture question</p></div>
			</article>
			<article data-transcript-row="true" data-perf-row="assistant" data-perf-row-streaming="${busy}" data-of="fixture-assistant">
				<div data-cds="AssistantMessage" data-is-streaming="${streaming}">
					<div data-cds="Prose"><div>Fixture answer</div></div>
				</div>
			</article>
			<form>
				<div contenteditable="true" class="tiptap ProseMirror" data-testid="chat-input"><p><br></p></div>
				<button data-testid="chat-input-send" ${disabled ? "disabled" : ""} hidden></button>
			</form>
		</main>`);
	// The captured scroller lacked a layout box while its transcript rows were visible.
	const visible = (node: Element) => !node.closest("[hidden]") && !node.matches('[data-testid="pane-scroller"]');
	const page = { observe: async () => snapshotChat(document, visible, "document", false, "claude") };
	let elapsed = 0;
	const timing = {
		now: () => elapsed,
		pause: async () => { elapsed += 100; },
		stableMs: 100,
		timeoutMs: 500,
	};
	expect(await readChatTurns(page, "fixture-user", "assistant", timing)).toEqual(expected);
});

test("Claude reads a two-exchange transcript and completes its second reply using visible article rows", async () => {
	const { document, visible } = fixture("claude-two-exchanges");
	const firstUser = "10000000-0000-4000-8000-000000000001";
	const secondUser = "30000000-0000-4000-8000-000000000003";
	const firstAssistant = "20000000-0000-4000-8000-000000000002";
	const secondAssistant = "40000000-0000-4000-8000-000000000004";
	// Layout-transparent wrappers lack a box although the article and its text render.
	const hasBox = (node: Element) =>
		visible(node) && !node.matches('[data-cds="AssistantMessage"], [data-cds="Prose"]');
	const page = {
		observe: async () => snapshotChat(document, hasBox, "document", false, "claude"),
		type: vi.fn(),
		dispatch: vi.fn(),
		screenshot: vi.fn().mockResolvedValue(null),
	};
	let elapsed = 0;
	const timing = {
		now: () => elapsed,
		pause: async () => { elapsed += 100; },
		stableMs: 100,
		timeoutMs: 500,
	};
	const lastReply = { id: secondAssistant, role: "assistant", text: "Second answer", complete: true };
	expect.soft(await readChatTurns(page, "latest", "assistant", timing)).toEqual({
		cursor: secondAssistant, turns: [],
	});
	expect.soft(await readChatTurns(page, firstAssistant, "assistant", timing)).toEqual({
		cursor: secondAssistant, turns: [lastReply],
	});
	expect.soft(await readChatTurns(page, firstUser, "assistant", timing)).toEqual({
		cursor: secondAssistant,
		turns: [{ id: firstAssistant, role: "assistant", text: "First answer", complete: true }, lastReply],
	});
	const receipt: Parameters<typeof waitChat>[1] = {
		state: "sent", document: "document", userKey: secondUser, userText: "Second question",
		action: "click", baselineAssistantKeys: [firstAssistant],
	};
	const expected = {
		state: "done", userKey: secondUser, assistantKey: secondAssistant, text: "Second answer",
	};
	expect(await waitChat(page, receipt, timing)).toEqual(expected);

	const secondArticle = element(document, `article[data-of="${secondAssistant}"]`);
	const laterAssistant = secondArticle.cloneNode(true) as Element;
	laterAssistant.setAttribute("data-of", "50000000-0000-4000-8000-000000000005");
	element(laterAssistant, '[data-cds="Prose"]').textContent = "Later assistant article";
	element(document, '[data-testid="pane-scroller"]').append(laterAssistant);
	element(secondArticle, '[data-testid="assistant-message"]').removeAttribute("data-turn-key");
	expect(await waitChat(page, receipt, timing)).toEqual(expected);
});

const goTask = "30000000-0000-4000-8000-000000000003";
const goReceipt = {
	state: "sent", document: "document", userKey: `${goTask}:2`, userText: "Second question",
	action: "click", baselineAssistantKeys: ["10000000-0000-4000-8000-000000000001"],
} as const;

test.each(["AI Rewriter", "Grammarly", "Go"])("Superhuman finds the %s composer", (name) => {
	const { document } = parseHTML(
		`<div data-testid="go-one-chat-input"><textarea placeholder="Chat with ${name}"></textarea></div>`,
	);
	const snapshot = snapshotChat(document, () => true, "document", false, "superhuman");

	expect(chatReadiness(snapshot)).toMatchObject({
		composer_present: true,
		target_ready: true,
	});
});

test("Superhuman selects the visible agent composer alongside hidden Go", () => {
	const { document } = parseHTML(`
		<div data-testid="go-one-chat-input">
			<textarea hidden placeholder="Chat with Go">Hidden draft</textarea>
			<textarea placeholder="Chat with AI Rewriter">Visible draft</textarea>
			<button aria-label="Send message"></button>
		</div>
	`);
	const snapshot = snapshotChat(document, (node) => !node.closest("[hidden]"), "document", false, "superhuman");

	expect(chatReadiness(snapshot)).toMatchObject({ composer_present: true, target_ready: true });
	expect(snapshot).toMatchObject({ composer: "Visible draft", action: "click" });
});

test.each([
	["duplicate matches", '<div data-testid="go-one-chat-input"><textarea placeholder="Chat with AI Rewriter"></textarea><textarea placeholder="Chat with Go"></textarea></div>'],
	["a hidden-only match", '<div data-testid="go-one-chat-input"><textarea hidden placeholder="Chat with Grammarly"></textarea></div>'],
	["a match outside the composer", '<textarea placeholder="Chat with Grammarly"></textarea>'],
])("Superhuman reports no ready composer with %s", (_case, html) => {
	const { document } = parseHTML(html);
	const snapshot = snapshotChat(document, (node) => !node.closest("[hidden]"), "document", false, "superhuman");

	expect(chatReadiness(snapshot)).toMatchObject({
		composer_present: false,
		target_ready: false,
	});
});

const goSendButton = '<button aria-label="Send message"></button>';
const goAgentEditor = '<textarea placeholder="Chat with AI Rewriter">Visible draft</textarea>';

test.each([
	["sibling container", `<div data-testid="go-one-chat-input">${goAgentEditor}</div>
		<div data-testid="go-one-chat-input">${goSendButton}</div>`],
	["parent container", `<div data-testid="go-one-chat-input">
		<div data-testid="go-one-chat-input">${goAgentEditor}</div>${goSendButton}</div>`],
	["nested container", `<div data-testid="go-one-chat-input">${goAgentEditor}
		<div data-testid="go-one-chat-input">${goSendButton}</div></div>`],
])("Superhuman ignores Send from a %s", (_scope, html) => {
	const { document } = parseHTML(html);
	const snapshot = snapshotChat(document, () => true, "document", false, "superhuman");

	expect(snapshot).toMatchObject({ composer: "Visible draft", action: null });
});

test("Superhuman wait fails immediately on an unknown enabled thread control", async () => {
	const { document, visible } = fixture("superhuman-two-exchanges");
	const thread = element(document, '[data-testid="chat-messages"]');
	thread.insertAdjacentHTML("beforeend", '<div role="button">Confirm action</div>');
	const page = {
		observe: async () => snapshotChat(document, visible, "document", false, "superhuman"),
		type: vi.fn(),
		dispatch: vi.fn(),
		screenshot: vi.fn(),
	};
	Object.defineProperty(document, "URL", { value: `https://go.superhuman.com/tasks/${goTask}` });
	const pause = vi.fn(async () => {});
	const verdict = await waitChat(page, { ...goReceipt, baselineAssistantKeys: [...goReceipt.baselineAssistantKeys] }, {
		now: () => 0, pause, timeoutMs: 50,
	});
	expect(verdict).toEqual({
		state: "failed", reason: "approval_requested", control_label: "Confirm action",
		approval_mode: "Ask for approval", screenshotPath: null,
	});
	expect(pause).not.toHaveBeenCalled();
	expect(page.dispatch).not.toHaveBeenCalled();
	expect(page.screenshot).not.toHaveBeenCalled();
});

test.each([
	'<button aria-label="Approve"></button>',
	'<a href="/actions/example">Confirm action</a>',
	'<input aria-label="Submit action">',
	'<button> </button>',
])("Superhuman fails closed on actionable thread markup %s", async (markup) => {
	const { document, visible } = fixture("superhuman-two-exchanges");
	Object.defineProperty(document, "URL", { value: `https://go.superhuman.com/tasks/${goTask}` });
	element(document, '[data-testid="chat-messages"]').insertAdjacentHTML("beforeend", markup);
	const screenshot = vi.fn();
	const result = await waitChat({
		observe: async () => snapshotChat(document, visible, "document", false, "superhuman"),
		type: vi.fn(), dispatch: vi.fn(), screenshot,
	}, { ...goReceipt, baselineAssistantKeys: [...goReceipt.baselineAssistantKeys] });
	expect(result).toMatchObject({ state: "failed", reason: "approval_requested" });
	expect(screenshot).not.toHaveBeenCalled();
});

test.each([
	["Go", "", "", "sent"],
	["Grammarly", "\n > ", "", "sent"],
	["Go", "", " different", "uncertain"],
	["Grammarly", "", "\n> > additional words", "uncertain"],
	["Go", "", " visible You:", "uncertain"],
])("Superhuman normalizes %s echo with prompt suffix %j and echo suffix %j", async (name, promptSuffix, echoSuffix, state) => {
	const { document, visible } = fixture("superhuman-two-exchanges");
	let url = name === "Go" ? `https://go.superhuman.com/tasks/${goTask}` : "https://go.superhuman.com/";
	Object.defineProperty(document, "URL", { get: () => url });
	const composer = element(document, "textarea") as HTMLTextAreaElement;
	composer.placeholder = `Chat with ${name}`;
	const send = element(document, '[aria-label="Send message"]');
	const conversation = element(document, '[data-testid="chat-messages"]');
	if (name !== "Go") conversation.replaceChildren();
	let elapsed = 0;
	const trace = vi.fn();
	const dispatch = vi.fn(async () => {
		url = `https://go.superhuman.com/tasks/${goTask}`;
		composer.value = "";
		send.setAttribute("disabled", "");
		conversation.insertAdjacentHTML("beforeend",
			`<div data-testid="UserChatMessage"><span class="origin-sr-only">You:</span><p>&gt; First line</p><p>&gt; Second line${echoSuffix}</p><p>&gt; &gt;</p></div>`);
	});
	const result = await sendChat({
		observe: async () => snapshotChat(document, visible, "document", false, "superhuman"),
		type: async (text) => {
			composer.value = text;
			send.removeAttribute("disabled");
		},
		dispatch,
		screenshot: vi.fn(),
	}, `> First line\n> Second line${promptSuffix}`, {
		now: () => elapsed, timeoutMs: 500, trace,
		pause: async (ms = 100) => { elapsed += ms; },
	});

	expect(dispatch).toHaveBeenCalledOnce();
	expect(result.state).toBe(state);
	expect(trace.mock.calls).toContainEqual([
		"confirmation_sample", "visible", expect.objectContaining({ promptMatches: state === "sent" }),
	]);
	if (state === "uncertain") {
		expect(result).toMatchObject({
			reason: "send_unconfirmed", predicates: { prompt_matches: false, fresh_user_echo: false },
		});
	}
});

test("Superhuman reads two exchanges and waits for both final state and idle Send", async () => {
	const { document, visible } = fixture("superhuman-two-exchanges");
	Object.defineProperty(document, "URL", { value: `https://go.superhuman.com/tasks/${goTask}` });
	const assistantKey = "20000000-0000-4000-8000-000000000002";
	const assistant = element(document, `[data-message-id="${assistantKey}"]`);
	const send = element(document, '[aria-label="Send message"]');
	assistant.setAttribute("data-message-state", "streaming");
	send.removeAttribute("disabled");
	element(document, '[data-testid="chat-messages"]').insertAdjacentHTML(
		"afterbegin", '<button>Past control</button>',
	);
	assistant.insertAdjacentHTML("beforeend",
		'<button hidden>Hidden action</button><button disabled>Disabled action</button>',
	);
	let elapsed = 0;
	const timing = {
		now: () => elapsed, stableMs: 100, timeoutMs: 1000,
		pause: async () => {
			elapsed += 100;
			if (elapsed === 200) assistant.setAttribute("data-message-state", "final");
			if (elapsed === 400) send.setAttribute("disabled", "");
		},
	};
	const page = {
		observe: async () => snapshotChat(document, visible, "document", false, "superhuman"),
		type: vi.fn(), dispatch: vi.fn(), screenshot: vi.fn(),
	};
	const result = await waitChat(page, { ...goReceipt, baselineAssistantKeys: [...goReceipt.baselineAssistantKeys] }, timing);
	expect(result).toEqual({
		state: "done", assistantKey, userKey: goReceipt.userKey, text: "Second answer",
		approval_mode: "Ask for approval",
	});
	expect(elapsed).toBe(500);
	expect(await readChatTurns(page, `${goTask}:0`, "assistant", timing)).toEqual({
		cursor: assistantKey,
		turns: [
			{ id: goReceipt.baselineAssistantKeys[0], role: "assistant", text: "First answer", complete: true },
			{ id: assistantKey, role: "assistant", text: "Second answer", complete: true },
		],
	});
});

test("Superhuman stops if the approval mode changes during wait", async () => {
	const { document, visible } = fixture("superhuman-two-exchanges");
	Object.defineProperty(document, "URL", { value: `https://go.superhuman.com/tasks/${goTask}` });
	const mode = element(document, '[aria-label="Approval mode: Ask for approval"]');
	let elapsed = 0;
	const page = {
		observe: async () => snapshotChat(document, visible, "document", false, "superhuman"),
		type: vi.fn(), dispatch: vi.fn(), screenshot: vi.fn(),
	};
	expect(await waitChat(page, { ...goReceipt, baselineAssistantKeys: [...goReceipt.baselineAssistantKeys] }, {
		now: () => elapsed, stableMs: 100, timeoutMs: 500,
		pause: async () => {
			elapsed += 100;
			mode.setAttribute("aria-label", "Approval mode: Always allow");
		},
	})).toEqual({
		state: "failed", reason: "approval_mode_changed", approval_mode: "Always allow", screenshotPath: null,
	});
	expect(elapsed).toBe(100);
	expect(page.screenshot).not.toHaveBeenCalled();
	expect(page.dispatch).not.toHaveBeenCalled();
});

test.each([
	{ userText: "Different question", baselineUserCount: 1, baselineLastAssistantKey: goReceipt.baselineAssistantKeys[0] },
	{ userText: "Second question", baselineUserCount: 1, baselineLastAssistantKey: "different-assistant" },
	{ userText: "Second question", baselineUserCount: 0, baselineLastAssistantKey: null },
])("Superhuman refuses to pair an uncertain receipt with a mismatched echo or baseline", async (baseline) => {
	const { document, visible } = fixture("superhuman-two-exchanges");
	Object.defineProperty(document, "URL", { value: `https://go.superhuman.com/tasks/${goTask}` });
	const dispatch = vi.fn();
	const result = await waitChat({
		observe: async () => snapshotChat(document, visible, "document", false, "superhuman"),
		type: vi.fn(), dispatch, screenshot: vi.fn().mockResolvedValue(null),
	}, {
		state: "uncertain",
		reason: "send_unconfirmed",
		provider: "superhuman",
		document: "document",
		taskId: goTask,
		...baseline,
	});
	expect(result).toMatchObject({ state: "failed", reason: "turn_changed" });
	expect(dispatch).not.toHaveBeenCalled();
});

test("stale effort proof prevents typing and dispatch", async () => {
	const { document, visible } = fixture("current");
	const type = vi.fn();
	const dispatch = vi.fn();
	const result = await sendChat({
		observe: async () => snapshotChat(document, visible, "document"),
		type, dispatch,
		effort: async () => ({ reason: "effort_unconfirmed" }),
		screenshot: async () => "unused.png",
	}, "Reply OK", { now: () => 0, pause: async () => {}, effort: "standard" });
	expect(result).toMatchObject({ state: "failed", reason: "effort_unconfirmed" });
	expect(type).not.toHaveBeenCalled();
	expect(dispatch).not.toHaveBeenCalled();
});

const syntheticQuote = ">> “Synthetic”\n>\n> *sample*";
const syntheticTail = "\n\n| A | B |\n| - | - |\n| X | Y |\n>";
const syntheticBody = "Inventory line for synthetic fixture 0123456789.\n".repeat(230).trimEnd();
const syntheticPrompt = syntheticQuote + "\n\n" + syntheticBody + syntheticTail;

test.each([
	{ scenario: "literal paragraphs" },
	{ scenario: "inline breaks", inline: true },
	{ scenario: "changed punctuation", edit: [3, 4, '"'] as const, offset: 3, expected: 0x201c, observed: 0x22 },
	{ scenario: "missing interior marker", edit: [15, 16, ""] as const, offset: 15, expected: 0x3e, observed: 0x0a },
	{ scenario: "missing terminal marker", edit: [-1] as const, offset: syntheticPrompt.length - 1, expected: 0x3e },
	{ scenario: "truncated tail", edit: [-syntheticTail.length] as const, offset: syntheticPrompt.length - syntheticTail.length, expected: 0x0a },
])("Claude checks a typed composer with $scenario before dispatch", async (row) => {
	const { document, visible } = fixture("claude-composer");
	const editor = element(document, '[data-testid="chat-input"]');
	const button = element(document, '[data-testid="chat-input-send"]');
	const dispatch = vi.fn(async () => {
		editor.replaceChildren(document.createElement("p"));
		button.setAttribute("disabled", "");
		const transcript = element(document, '[data-testid="pane-scroller"]');
		transcript.innerHTML = '<article data-transcript-row="true" data-perf-row="human" data-of="fixture-turn"><div data-testid="user-message"><p></p></div></article>';
		element(transcript, "p").textContent = syntheticPrompt;
	});
	element(editor, "p").append(document.createElement("br"));
	const actual = row.edit
		? syntheticPrompt.slice(0, row.edit[0]) + (row.edit.length === 3 ? row.edit[2] + syntheticPrompt.slice(row.edit[1]) : "")
		: syntheticPrompt;
	let elapsed = 0;
	const result = await sendChat({
		observe: async () => snapshotChat(document, visible, "document", false, "claude"),
		type: async () => {
			editor.replaceChildren();
			const groups = actual.split("\n");
			if (row.inline) groups.splice(0, 3, groups.slice(0, 3).join("\n"));
			for (const group of groups) {
				const paragraph = document.createElement("p");
				if (!group) paragraph.append(document.createElement("br"));
				else group.split("\n").forEach((line, index) => {
					if (index) paragraph.append(document.createElement("br"));
					paragraph.append(document.createTextNode(line));
				});
				editor.append(paragraph);
			}
			button.removeAttribute("disabled");
		},
		dispatch,
		screenshot: async () => "fixture.png",
	}, syntheticPrompt, { now: () => elapsed, pause: async () => { elapsed += 100; }, timeoutMs: 300 });
	expect(syntheticPrompt.length).toBeLessThanOrEqual(12_000);
	if (row.edit) {
		expect(dispatch).not.toHaveBeenCalled();
		expect(result).toMatchObject({
			state: "failed", reason: "composer_mismatch",
			composer_mismatch: {
				expected_length: syntheticPrompt.length, observed_length: actual.length, offset: row.offset,
				expected_code_point: row.expected, observed_code_point: row.observed ?? "eof",
			},
		});
	} else {
		expect(dispatch).toHaveBeenCalledExactlyOnceWith("click", syntheticPrompt, expect.any(Object));
		expect(result).toMatchObject({ state: "sent", action: "click" });
	}
});

test.each([
	{ role: "log", duplicate: false, thread: true, cursor: true },
	{ role: "region", duplicate: false, thread: true, cursor: true },
	{ role: "region", duplicate: true, thread: true, cursor: false },
	{ role: "region", duplicate: false, thread: false, cursor: false },
])("Go turn baseline with scrollport $role (duplicate: $duplicate, thread: $thread)", async (scenario) => {
	const { document, visible } = fixture("superhuman-two-exchanges");
	Object.defineProperty(document, "visibilityState", { value: "hidden" });
	const scrollport = element(document, '[data-testid="chat-scrollport"]');
	scrollport.setAttribute("role", scenario.role);
	if (scenario.duplicate) {
		scrollport.insertAdjacentHTML("beforeend", '<div data-testid="chat-scrollport" role="log"></div>');
	}
	if (!scenario.thread) {
		element(document, '[data-testid="chat-messages"]').removeAttribute("data-testid");
	}
	const page = { observe: async () => snapshotChat(document, visible, "document", false, "superhuman") };
	const result = await readChatTurns(page, "latest", "assistant");
	if (scenario.cursor) {
		expect(result).toEqual({ turns: [], cursor: "20000000-0000-4000-8000-000000000002" });
	} else {
		expect(result).toMatchObject({ reason: "cursor_unavailable" });
	}
});
