import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export type PrivateTermRefusal =
	| { reason: "private_terms_unavailable" | "allow_file_invalid" }
	| { reason: "private_term_hit"; hit_count: number; term_indices: number[] };

const nonblank = z.string().refine((value) => value.trim().length > 0);
const allowPolicy = z.object({
	version: z.literal(1),
	entries: z.array(z.object({
		caller: nonblank,
		indices: z.array(z.number().int().positive()),
		terms_sha256: nonblank,
		ticket: nonblank,
	}).strict()),
}).strict();

// Generated against Python 3.12.3 / Unicode 15.0.0 and Node Unicode 16.0.
// See docs/dev-fixes-log.md for the generator.
const caseFoldExceptions = new Map<string, string>([
	["\u0131", "\u0131"],
	["\u13a0", "\u13a0"],
	["\u13a1", "\u13a1"],
	["\u13a2", "\u13a2"],
	["\u13a3", "\u13a3"],
	["\u13a4", "\u13a4"],
	["\u13a5", "\u13a5"],
	["\u13a6", "\u13a6"],
	["\u13a7", "\u13a7"],
	["\u13a8", "\u13a8"],
	["\u13a9", "\u13a9"],
	["\u13aa", "\u13aa"],
	["\u13ab", "\u13ab"],
	["\u13ac", "\u13ac"],
	["\u13ad", "\u13ad"],
	["\u13ae", "\u13ae"],
	["\u13af", "\u13af"],
	["\u13b0", "\u13b0"],
	["\u13b1", "\u13b1"],
	["\u13b2", "\u13b2"],
	["\u13b3", "\u13b3"],
	["\u13b4", "\u13b4"],
	["\u13b5", "\u13b5"],
	["\u13b6", "\u13b6"],
	["\u13b7", "\u13b7"],
	["\u13b8", "\u13b8"],
	["\u13b9", "\u13b9"],
	["\u13ba", "\u13ba"],
	["\u13bb", "\u13bb"],
	["\u13bc", "\u13bc"],
	["\u13bd", "\u13bd"],
	["\u13be", "\u13be"],
	["\u13bf", "\u13bf"],
	["\u13c0", "\u13c0"],
	["\u13c1", "\u13c1"],
	["\u13c2", "\u13c2"],
	["\u13c3", "\u13c3"],
	["\u13c4", "\u13c4"],
	["\u13c5", "\u13c5"],
	["\u13c6", "\u13c6"],
	["\u13c7", "\u13c7"],
	["\u13c8", "\u13c8"],
	["\u13c9", "\u13c9"],
	["\u13ca", "\u13ca"],
	["\u13cb", "\u13cb"],
	["\u13cc", "\u13cc"],
	["\u13cd", "\u13cd"],
	["\u13ce", "\u13ce"],
	["\u13cf", "\u13cf"],
	["\u13d0", "\u13d0"],
	["\u13d1", "\u13d1"],
	["\u13d2", "\u13d2"],
	["\u13d3", "\u13d3"],
	["\u13d4", "\u13d4"],
	["\u13d5", "\u13d5"],
	["\u13d6", "\u13d6"],
	["\u13d7", "\u13d7"],
	["\u13d8", "\u13d8"],
	["\u13d9", "\u13d9"],
	["\u13da", "\u13da"],
	["\u13db", "\u13db"],
	["\u13dc", "\u13dc"],
	["\u13dd", "\u13dd"],
	["\u13de", "\u13de"],
	["\u13df", "\u13df"],
	["\u13e0", "\u13e0"],
	["\u13e1", "\u13e1"],
	["\u13e2", "\u13e2"],
	["\u13e3", "\u13e3"],
	["\u13e4", "\u13e4"],
	["\u13e5", "\u13e5"],
	["\u13e6", "\u13e6"],
	["\u13e7", "\u13e7"],
	["\u13e8", "\u13e8"],
	["\u13e9", "\u13e9"],
	["\u13ea", "\u13ea"],
	["\u13eb", "\u13eb"],
	["\u13ec", "\u13ec"],
	["\u13ed", "\u13ed"],
	["\u13ee", "\u13ee"],
	["\u13ef", "\u13ef"],
	["\u13f0", "\u13f0"],
	["\u13f1", "\u13f1"],
	["\u13f2", "\u13f2"],
	["\u13f3", "\u13f3"],
	["\u13f4", "\u13f4"],
	["\u13f5", "\u13f5"],
	["\u13f8", "\u13f0"],
	["\u13f9", "\u13f1"],
	["\u13fa", "\u13f2"],
	["\u13fb", "\u13f3"],
	["\u13fc", "\u13f4"],
	["\u13fd", "\u13f5"],
	["\u1c89", "\u1c89"],
	["\u1e9e", "ss"],
	["\ua7cb", "\ua7cb"],
	["\ua7cc", "\ua7cc"],
	["\ua7da", "\ua7da"],
	["\ua7dc", "\ua7dc"],
	["\uab70", "\u13a0"],
	["\uab71", "\u13a1"],
	["\uab72", "\u13a2"],
	["\uab73", "\u13a3"],
	["\uab74", "\u13a4"],
	["\uab75", "\u13a5"],
	["\uab76", "\u13a6"],
	["\uab77", "\u13a7"],
	["\uab78", "\u13a8"],
	["\uab79", "\u13a9"],
	["\uab7a", "\u13aa"],
	["\uab7b", "\u13ab"],
	["\uab7c", "\u13ac"],
	["\uab7d", "\u13ad"],
	["\uab7e", "\u13ae"],
	["\uab7f", "\u13af"],
	["\uab80", "\u13b0"],
	["\uab81", "\u13b1"],
	["\uab82", "\u13b2"],
	["\uab83", "\u13b3"],
	["\uab84", "\u13b4"],
	["\uab85", "\u13b5"],
	["\uab86", "\u13b6"],
	["\uab87", "\u13b7"],
	["\uab88", "\u13b8"],
	["\uab89", "\u13b9"],
	["\uab8a", "\u13ba"],
	["\uab8b", "\u13bb"],
	["\uab8c", "\u13bc"],
	["\uab8d", "\u13bd"],
	["\uab8e", "\u13be"],
	["\uab8f", "\u13bf"],
	["\uab90", "\u13c0"],
	["\uab91", "\u13c1"],
	["\uab92", "\u13c2"],
	["\uab93", "\u13c3"],
	["\uab94", "\u13c4"],
	["\uab95", "\u13c5"],
	["\uab96", "\u13c6"],
	["\uab97", "\u13c7"],
	["\uab98", "\u13c8"],
	["\uab99", "\u13c9"],
	["\uab9a", "\u13ca"],
	["\uab9b", "\u13cb"],
	["\uab9c", "\u13cc"],
	["\uab9d", "\u13cd"],
	["\uab9e", "\u13ce"],
	["\uab9f", "\u13cf"],
	["\uaba0", "\u13d0"],
	["\uaba1", "\u13d1"],
	["\uaba2", "\u13d2"],
	["\uaba3", "\u13d3"],
	["\uaba4", "\u13d4"],
	["\uaba5", "\u13d5"],
	["\uaba6", "\u13d6"],
	["\uaba7", "\u13d7"],
	["\uaba8", "\u13d8"],
	["\uaba9", "\u13d9"],
	["\uabaa", "\u13da"],
	["\uabab", "\u13db"],
	["\uabac", "\u13dc"],
	["\uabad", "\u13dd"],
	["\uabae", "\u13de"],
	["\uabaf", "\u13df"],
	["\uabb0", "\u13e0"],
	["\uabb1", "\u13e1"],
	["\uabb2", "\u13e2"],
	["\uabb3", "\u13e3"],
	["\uabb4", "\u13e4"],
	["\uabb5", "\u13e5"],
	["\uabb6", "\u13e6"],
	["\uabb7", "\u13e7"],
	["\uabb8", "\u13e8"],
	["\uabb9", "\u13e9"],
	["\uabba", "\u13ea"],
	["\uabbb", "\u13eb"],
	["\uabbc", "\u13ec"],
	["\uabbd", "\u13ed"],
	["\uabbe", "\u13ee"],
	["\uabbf", "\u13ef"],
	["\u{10d50}", "\u{10d50}"],
	["\u{10d51}", "\u{10d51}"],
	["\u{10d52}", "\u{10d52}"],
	["\u{10d53}", "\u{10d53}"],
	["\u{10d54}", "\u{10d54}"],
	["\u{10d55}", "\u{10d55}"],
	["\u{10d56}", "\u{10d56}"],
	["\u{10d57}", "\u{10d57}"],
	["\u{10d58}", "\u{10d58}"],
	["\u{10d59}", "\u{10d59}"],
	["\u{10d5a}", "\u{10d5a}"],
	["\u{10d5b}", "\u{10d5b}"],
	["\u{10d5c}", "\u{10d5c}"],
	["\u{10d5d}", "\u{10d5d}"],
	["\u{10d5e}", "\u{10d5e}"],
	["\u{10d5f}", "\u{10d5f}"],
	["\u{10d60}", "\u{10d60}"],
	["\u{10d61}", "\u{10d61}"],
	["\u{10d62}", "\u{10d62}"],
	["\u{10d63}", "\u{10d63}"],
	["\u{10d64}", "\u{10d64}"],
	["\u{10d65}", "\u{10d65}"],
]);

const pythonTrim = /^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu;
const zeroWidth = /[\u200b\u200c\u200d\u2060\ufeff]/gu;

function foldForMatching(text: string): string {
	let folded = "";
	for (const character of text.replace(zeroWidth, "").normalize("NFKC")) {
		folded += caseFoldExceptions.get(character) ?? character.toUpperCase().toLowerCase();
	}
	return folded;
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function readPolicyFile(path: string): Promise<Buffer> {
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await handle.stat();
		if (!info.isFile() || (process.getuid && info.uid !== process.getuid())) {
			throw new Error("Expected a regular policy file owned by the current user.");
		}
		return await handle.readFile();
	} finally {
		await handle.close();
	}
}

export async function privateTermRefusal(prompt: string): Promise<PrivateTermRefusal | undefined> {
	const caller = process.env.CODEX_OPS_CALLER;
	if (!caller?.trim()) return { reason: "private_terms_unavailable" };
	const home = homedir();
	let terms: string[];
	let digest: string;
	try {
		const bytes = await readPolicyFile(process.env.CODEX_OPS_PRIVATE_TERMS ??
			join(home, ".local", "state", "private-term-scan", "terms.txt"));
		terms = decoder.decode(bytes).split("\n")
			.map((term) => term.replace(pythonTrim, ""))
			.filter((term) => term.length > 0)
			.map(foldForMatching);
		if (!terms.some((term) => term.length > 0)) return { reason: "private_terms_unavailable" };
		digest = createHash("sha256").update(bytes).digest("hex");
	} catch {
		return { reason: "private_terms_unavailable" };
	}

	const approved = new Set<number>();
	try {
		const bytes = await readPolicyFile(join(home, ".config", "codex-ops", "chat-send-allow.json"));
		const { entries } = allowPolicy.parse(JSON.parse(decoder.decode(bytes)));
		for (const entry of entries) {
			if (entry.caller !== caller || entry.terms_sha256 !== digest) continue;
			if (entry.indices.some((index) => index > terms.length)) return { reason: "allow_file_invalid" };
			for (const index of entry.indices) approved.add(index);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { reason: "allow_file_invalid" };
	}

	const foldedPrompt = foldForMatching(prompt);
	const indices = terms.flatMap((term, offset) => {
		const index = offset + 1;
		if (approved.has(index) || term.length === 0) return [];
		return foldedPrompt.includes(term) ? [index] : [];
	});
	if (indices.length > 0) {
		return { reason: "private_term_hit", hit_count: indices.length, term_indices: indices };
	}
}
