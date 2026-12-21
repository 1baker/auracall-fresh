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
			.map((term) => term.trim().normalize("NFKC"))
			.filter((term) => term.length > 0);
		if (terms.length === 0) return { reason: "private_terms_unavailable" };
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

	const normalizedPrompt = prompt.normalize("NFKC");
	const indices = terms.flatMap((term, offset) => {
		const index = offset + 1;
		if (approved.has(index)) return [];
		const literal = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		return new RegExp(literal, "iu").test(normalizedPrompt) ? [index] : [];
	});
	if (indices.length > 0) {
		return { reason: "private_term_hit", hit_count: indices.length, term_indices: indices };
	}
}
