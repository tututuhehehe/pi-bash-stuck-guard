import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Package root (the folder containing index.ts, prompt.json, package.json).
 * This file lives in src/, so the root is one level up. Falls back to the
 * canonical global install location when module URL resolution fails
 * (virtual paths under some loaders).
 */
export const EXT_ROOT = ((): string => {
	const fallback = join(homedir(), ".pi", "agent", "extensions", "bash-stuck-guard");
	try {
		const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
		return existsSync(join(root, "prompt.json")) || existsSync(root) ? root : fallback;
	} catch {
		return fallback;
	}
})();

export const MAX_TIMEOUT_MS = 2_147_483_647;

const DEBUG = process.env.PI_BASH_GUARD_DEBUG === "1";

export function debug(message: string): void {
	if (DEBUG) console.error(`[bash-stuck-guard] ${message}`);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stripAnsi(text: string): string {
	return text
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

export function truncateMiddle(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const head = Math.ceil(maxChars * 0.6);
	const tail = maxChars - head;
	return `${text.slice(0, head)}\n...[truncated]...\n${text.slice(-tail)}`;
}

export function lastLines(text: string, maxLines: number, maxChars: number): string {
	const lines = stripAnsi(text).split("\n").slice(-maxLines);
	const joined = lines.join("\n");
	return joined.length <= maxChars ? joined : joined.slice(-maxChars);
}
