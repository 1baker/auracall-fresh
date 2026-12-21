import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export type PrivateTermRefusal = {
	reason: "private_terms_unavailable" | "allow_file_invalid";
} | {
	reason: "private_term_hit";
	hit_count: number;
	term_indices: number[];
};

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const allowSchema = z.strictObject({
	version: z.literal(1),
	entries: z.array(z.strictObject({
		caller: z.string().refine(value => value.trim().length > 0),
		indices: z.array(z.number().int().positive()),
		terms_sha256: z.string().refine(value => value.trim().length > 0),
		ticket: z.string().refine(value => value.trim().length > 0),
	})),
});

async function readTerms(path: string) {
	const file = await open(path, readFlags);
	try {
		const info = await file.stat();
		if (!info.isFile() || info.uid !== process.getuid?.()) throw Error("Invalid terms file metadata");
		return await file.readFile();
	} finally {
		await file.close();
	}
}

async function approvedIndices(path: string, caller: string, digest: string, termCount: number) {
	const file = await open(path, readFlags).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	const approved = new Set<number>();
	if (!file) return approved;
	try {
		const info = await file.stat();
		if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1
			|| (info.mode & 0o7777) !== 0o600) throw Error("Invalid allow file metadata");

		const bytes = Buffer.alloc(4097);
		let offset = 0;
		while (offset < bytes.length) {
			const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		if (offset === bytes.length) throw Error("Oversized allow file");

		const raw = decoder.decode(bytes.subarray(0, offset));
		const policy = allowSchema.parse(JSON.parse(raw));
		// JSON.parse overwrites duplicate properties. Count keys against the strict schema.
		const tokens = raw.match(/"(?:\\.|[^"\\])*"|:/g) ?? [];
		if (tokens.filter(token => token === ":").length !== 2 + 4 * policy.entries.length)
			throw Error("Duplicate allow file keys");

		for (const entry of policy.entries) {
			if (entry.caller === caller && entry.terms_sha256 === digest) {
				for (const index of entry.indices) {
					if (index > termCount) throw Error("Allow index exceeds term count");
					approved.add(index);
				}
			}
		}
		return approved;
	} finally {
		await file.close();
	}
}

export async function privateTermRefusal(prompt: string): Promise<PrivateTermRefusal | undefined> {
	const home = homedir();
	let digest: string;
	let terms: string[];
	try {
		const raw = await readTerms(process.env.CODEX_OPS_PRIVATE_TERMS
			?? join(home, ".local/state/private-term-scan/terms.txt"));
		terms = decoder.decode(raw).split("\n").filter(line => line.trim());
		digest = createHash("sha256").update(raw).digest("hex");
	} catch {
		return { reason: "private_terms_unavailable" };
	}

	const caller = process.env.CODEX_OPS_CALLER;
	if (!caller?.trim()) return { reason: "allow_file_invalid" };
	let approved: Set<number>;
	try {
		approved = await approvedIndices(join(home, ".config/codex-ops/chat-send-allow.json"), caller, digest, terms.length);
	} catch {
		return { reason: "allow_file_invalid" };
	}

	const hits = terms.flatMap((term, offset) => {
		const index = offset + 1;
		const literal = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		return !approved.has(index) && new RegExp(literal, "iu").test(prompt) ? [index] : [];
	});
	if (hits.length) return { reason: "private_term_hit", hit_count: hits.length, term_indices: hits };
}
