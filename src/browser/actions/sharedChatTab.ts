import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ChatCdpCommandError } from "./chatCdpAttach.js";

export type SharedEndpoint = "chatgpt" | "derpy";
const bindingSchema = z.strictObject({
	port: z.number().int().min(1).max(65535),
	tabId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$(?![\s\S])/),
	chatgptPath: z.string().regex(/^\/c\/[A-Za-z0-9_-]+$(?![\s\S])/),
	derpyPath: z.string().regex(/^\/dots\/(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{32})~[0-9a-f]{32}$(?![\s\S])/),
});
type Binding = z.infer<typeof bindingSchema>;

function privateFile(info: Stats) {
	return info.isFile() && info.uid === process.getuid?.() && info.nlink === 1
		&& (info.mode & 0o7777) === 0o600;
}

export async function readSharedChatTab(): Promise<Binding | undefined> {
	try {
		const path = join(homedir(), ".config", "codex-ops", "shared-chatgpt-tab.json");
		const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
			.catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
			});
		if (!file) return;
		try {
			if (!privateFile(await file.stat())) throw Error("Invalid file metadata");
			const bytes = Buffer.alloc(4097);
			let offset = 0;
			while (offset < bytes.length) {
				const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null);
				if (!bytesRead) break;
				offset += bytesRead;
			}
			if (offset === bytes.length) throw Error("Oversized binding");
			const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, offset));
			const binding = bindingSchema.parse(JSON.parse(raw));
			// The strict flat schema rejects unknown keys. Count actual key tokens as
			// well because JSON.parse would silently overwrite duplicate properties.
			if ([...raw.matchAll(/"(?:\\.|[^"\\])*"\s*:/g)].length !== 4) throw Error("Duplicate keys");
			return binding;
		} finally {
			await file.close();
		}
	} catch {
		throw new ChatCdpCommandError("shared_chat_tab_invalid", "The communications hub binding is invalid.");
	}
}

export async function sharedHubPath(
	binding: Binding | undefined,
	options: { port: number; tabId?: string; endpoint?: SharedEndpoint; lockFd?: string },
): Promise<string> {
	try {
		const { port, tabId, endpoint, lockFd } = options;
		if (!binding || port !== binding.port || tabId !== binding.tabId
			|| (endpoint !== "chatgpt" && endpoint !== "derpy")
			|| !lockFd || !/^[0-9]{1,9}$/.test(lockFd) || Number(lockFd) < 3) throw Error("Invalid hub operation");

		// Match HubGuard.tab_operation's lock naming and require its inherited
		// open file description to hold the exclusive flock.
		const key = createHash("sha256").update(`[${port}, ${JSON.stringify(tabId)}]`).digest("hex");
		const path = join(homedir(), ".local", "state", "codex-ops", "comms", `tab-${key}.lock`);
		const lock = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const info = await lock.stat({ bigint: true });
			const inherited = await stat(`/proc/self/fd/${lockFd}`, { bigint: true });
			const locks = await readFile(`/proc/self/fdinfo/${lockFd}`, "utf8");
			if (!info.isFile() || info.uid !== BigInt(process.getuid?.() ?? -1) ||
				info.nlink !== 1n || (info.mode & 0o7777n) !== 0o600n ||
				info.ino !== inherited.ino || info.dev !== inherited.dev ||
				!/^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+/m.test(locks)) throw Error("Missing operation lock");
		} finally {
			await lock.close();
		}
		return endpoint === "chatgpt" ? binding.chatgptPath : binding.derpyPath;
	} catch {
		throw new ChatCdpCommandError("shared_tab_owned_by_hub", "The communications hub owns the shared ChatGPT tab.");
	}
}
