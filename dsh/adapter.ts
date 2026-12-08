import * as nodeFs from "node:fs";
import * as path from "node:path";
import type { McpAnalyzeResult } from "../clients/lens-engine.js";

export interface DshExecLike {
	toolName?: string;
	name?: string;
	args?: Record<string, unknown>;
	input?: Record<string, unknown>;
	agent?: {
		session?: {
			header?: {
				cwd?: string;
			};
		};
	};
}

export function resolveDshCwd(
	execOrCtx: DshExecLike | undefined,
	explicitCwd?: unknown,
): string {
	if (typeof explicitCwd === "string" && explicitCwd.trim().length > 0) {
		return path.resolve(explicitCwd);
	}
	const sessionCwd = execOrCtx?.agent?.session?.header?.cwd;
	if (typeof sessionCwd === "string" && sessionCwd.trim().length > 0) {
		return path.resolve(sessionCwd);
	}
	return process.cwd();
}

export function extractExecToolName(exec: DshExecLike): string {
	return String(exec.toolName ?? exec.name ?? "").trim();
}

export function extractExecArgs(exec: DshExecLike): Record<string, unknown> {
	const raw = exec.args ?? exec.input;
	return raw && typeof raw === "object" ? raw : {};
}

export function extractTargetPath(
	args: Record<string, unknown>,
	cwd: string,
): string | undefined {
	const raw = args.path ?? args.file_path ?? args.filePath;
	if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
	return path.resolve(cwd, raw);
}

export function isReadToolCall(
	toolName: string,
	args: Record<string, unknown>,
): boolean {
	if (toolName === "read") return true;
	if (toolName === "str_replace_editor") {
		return args.command === "view" || args.command === undefined;
	}
	return false;
}

export function isEditOrWriteToolCall(
	toolName: string,
	args: Record<string, unknown>,
): { isMutation: boolean; requiresPriorRead: boolean } {
	if (toolName === "edit") {
		return { isMutation: true, requiresPriorRead: true };
	}
	if (toolName === "write") {
		return { isMutation: true, requiresPriorRead: false };
	}
	if (toolName === "str_replace_editor") {
		const cmd = String(args.command ?? "");
		if (cmd === "str_replace" || cmd === "insert") {
			return { isMutation: true, requiresPriorRead: true };
		}
		if (cmd === "create") {
			return { isMutation: true, requiresPriorRead: false };
		}
	}
	return { isMutation: false, requiresPriorRead: false };
}

export function isGitCommitCommand(
	toolName: string,
	args: Record<string, unknown>,
): boolean {
	if (toolName !== "bash") return false;
	const cmd = typeof args.command === "string" ? args.command : "";
	return /(?:^|[;&|]\s*)git\s+(?:-[^\s]+\s+)*commit(?:\s|$)/.test(cmd);
}

export class ReadGuardTracker {
	private readonly readPaths = new Set<string>();

	recordRead(filePath: string): void {
		this.readPaths.add(path.resolve(filePath));
	}

	hasRead(filePath: string): boolean {
		return this.readPaths.has(path.resolve(filePath));
	}

	/** Only block editing an existing file that has not been read in this session. */
	shouldBlockEdit(filePath: string): boolean {
		const resolved = path.resolve(filePath);
		if (this.readPaths.has(resolved)) return false;
		return nodeFs.existsSync(resolved);
	}

	clear(): void {
		this.readPaths.clear();
	}
}

export class BlockerTracker {
	private readonly blockersByFile = new Map<string, string[]>();

	update(filePath: string, result: McpAnalyzeResult): void {
		const key = path.resolve(filePath);
		const messages = result.diagnostics
			.filter((d) => d.severity === "error")
			.slice(0, 10)
			.map((d) => {
				const loc = d.line !== undefined ? `:${d.line}` : "";
				return `${path.basename(key)}${loc} ${d.message}`;
			});
		if (result.counts.blockers > 0 && messages.length === 0) {
			messages.push(
				`${path.basename(key)}: ${result.counts.blockers} blocking diagnostic(s)`,
			);
		}
		if (messages.length > 0) {
			this.blockersByFile.set(key, messages);
		} else {
			this.blockersByFile.delete(key);
		}
	}

	hasBlockers(): boolean {
		return this.blockersByFile.size > 0;
	}

	summaryLines(maxLines = 10): string[] {
		const lines: string[] = [];
		for (const entries of this.blockersByFile.values()) {
			for (const line of entries) {
				lines.push(line);
				if (lines.length >= maxLines) return lines;
			}
		}
		return lines;
	}

	clear(): void {
		this.blockersByFile.clear();
	}
}

export function formatAnalyzeSummary(
	result: McpAnalyzeResult,
	cwd: string,
): string | undefined {
	const rel = path.relative(cwd, result.filePath) || result.filePath;
	const { blockers, warnings, diagnostics } = result.counts;
	if (diagnostics === 0 && blockers === 0 && warnings === 0) {
		return undefined;
	}
	const lines = [
		`[dsh-lens] ${rel}: ${blockers} blocking, ${warnings} warning(s), ${diagnostics} total`,
	];
	for (const d of result.diagnostics.slice(0, 8)) {
		const loc = d.line !== undefined ? `:${d.line}` : "";
		const sev = d.severity === "error" ? "ERROR" : "WARN";
		lines.push(`- ${sev} ${rel}${loc}: ${d.message}`);
	}
	return lines.join("\n");
}
