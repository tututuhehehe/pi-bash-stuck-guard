import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { GuardConfig } from "./config.ts";
import { EXT_ROOT, debug, isRecord } from "./util.ts";

export interface PromptDef {
	instructions: string;
	criteria: Record<string, string>;
}

const REQUIRED_CRITERIA_KEYS = ["kill_now", "wait_120", "wait_210", "wait_510", "never"] as const;

/**
 * Load the classifier prompt from prompt.json next to the extension entry.
 * This file is the ONLY source of prompt text (no built-in copy in code):
 * returns null when the file is missing/invalid/incomplete, which makes
 * classification unavailable (backup fails the same way, then the default
 * deadline applies) rather than silently using stale embedded wording.
 */
export function loadPrompt(): PromptDef | null {
	let raw: string;
	try {
		raw = readFileSync(join(EXT_ROOT, "prompt.json"), "utf8").replace(/^\uFEFF/, "");
	} catch (error) {
		debug(`prompt.json unreadable (${error instanceof Error ? error.message : String(error)}) — classification unavailable`);
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		debug(`prompt.json parse failed (${error instanceof Error ? error.message : String(error)}) — classification unavailable`);
		return null;
	}
	if (!isRecord(parsed) || typeof parsed.instructions !== "string" || !parsed.instructions) {
		debug("prompt.json missing/invalid instructions — classification unavailable");
		return null;
	}
	if (!isRecord(parsed.criteria)) {
		debug("prompt.json missing/invalid criteria — classification unavailable");
		return null;
	}
	const criteria: Record<string, string> = {};
	for (const key of REQUIRED_CRITERIA_KEYS) {
		const value = parsed.criteria[key];
		if (typeof value !== "string" || !value) {
			debug(`prompt.json criteria.${key} missing/invalid — classification unavailable`);
			return null;
		}
		criteria[key] = value;
	}
	return { instructions: parsed.instructions, criteria };
}

/**
 * Build the criteria texts for the classifier from the prompt templates,
 * substituting {waitSeconds} with the active config waits (wait_* keys
 * only; kill_now/never texts are used verbatim).
 */
export function buildCriteria(cfg: GuardConfig, prompt: PromptDef): Record<string, string> {
	const criteria: Record<string, string> = {};
	for (const key of Object.keys(cfg.waitsMs)) {
		const template = prompt.criteria[key] ?? key;
		criteria[key] = key.startsWith("wait_")
			? template.replaceAll("{waitSeconds}", String(Math.round((cfg.waitsMs[key] ?? 0) / 1000)))
			: template;
	}
	return criteria;
}
