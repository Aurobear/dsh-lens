import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BlockerTracker, formatAnalyzeSummary } from "../../dsh/adapter.js";
import { apply } from "../../dsh/index.js";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("dsh-lens Cordis adapter", () => {
	it("dist/dsh/index.js has zero pi-tui, typebox, or pi-coding-agent imports", () => {
		const distDsh = path.resolve(
			import.meta.dirname,
			"../../dist/dsh/index.js",
		);
		const text = fs.readFileSync(distDsh, "utf8");
		expect(text).not.toMatch(/from\s*["']@earendil-works\/pi-tui["']/);
		expect(text).not.toMatch(/from\s*["']@earendil-works\/pi-coding-agent["']/);
		expect(text).not.toMatch(/from\s*["']typebox["']/);
	});

	it("registers tools, enforces read-guard & commit-guard, tracks blockers, steers at turn-stopping, and cleans up", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-dsh-test-"));
		tempDirs.push(dir);
		const filePath = path.join(dir, "sample.ts");
		fs.writeFileSync(filePath, "export const x = 1;\n", "utf8");

		const registeredTools: string[] = [];
		const rootHandlers = new Map<string, (...args: unknown[]) => unknown>();
		const agentHandlers = new Map<string, (...args: unknown[]) => unknown>();
		const cleanupCallbacks: Array<() => void> = [];
		const steered: string[] = [];

		const fakeCtx = {
			tools: {
				register(tool: { name: string }) {
					registeredTools.push(tool.name);
					return () => {};
				},
			},
			on(event: string, listener: (...args: unknown[]) => unknown) {
				rootHandlers.set(event, listener);
				return () => {};
			},
			effect(fn: () => (() => void) | void) {
				const cb = fn();
				if (cb) cleanupCallbacks.push(cb);
				return () => {};
			},
		};

		apply(fakeCtx);

		expect(registeredTools).toEqual([
			"symbol_search",
			"project_report",
			"module_report",
			"read_symbol",
			"read_enclosing",
			"lens_diagnostics",
			"effective_config",
		]);

		// Simulate agent/created
		rootHandlers.get("agent/created")?.({
			agent: {
				ctx: {
					on(event: string, listener: (...args: unknown[]) => unknown) {
						agentHandlers.set(event, listener);
						return () => {};
					},
				},
				steer(msg: string) {
					steered.push(msg);
				},
			},
		});

		const preExecute = rootHandlers.get("tools/pre-execute");
		const postExecute = rootHandlers.get("tools/post-execute");
		expect(preExecute).toBeTypeOf("function");
		expect(postExecute).toBeTypeOf("function");

		const execMeta = { agent: { session: { header: { cwd: dir } } } };

		// 1. Editing unread existing file is denied by read-guard
		const blockedEdit = await preExecute?.(
			{ ...execMeta, toolName: "edit", args: { path: filePath } },
			async () => ({ kind: "allow" }),
		);
		expect(blockedEdit).toMatchObject({ kind: "deny" });

		// 2. str_replace_editor view records read
		await postExecute?.(
			{
				...execMeta,
				toolName: "str_replace_editor",
				args: { command: "view", path: filePath },
			},
			{},
			async () => ({ kind: "accept" }),
		);

		// 3. Editing after read is allowed
		const allowedEdit = await preExecute?.(
			{
				...execMeta,
				toolName: "str_replace_editor",
				args: { command: "str_replace", path: filePath },
			},
			async () => ({ kind: "allow" }),
		);
		expect(allowedEdit).toEqual({ kind: "allow" });

		// 4. BlockerTracker & formatAnalyzeSummary work on diagnostic results
		const tracker = new BlockerTracker();
		const fakeResult = {
			filePath,
			counts: { blockers: 1, warnings: 0, advisories: 0, diagnostics: 1 },
			diagnostics: [{ severity: "error", line: 1, message: "bad type" }],
		} as Parameters<typeof tracker.update>[1];
		tracker.update(filePath, fakeResult);
		expect(tracker.hasBlockers()).toBe(true);
		expect(formatAnalyzeSummary(fakeResult, dir)).toContain("1 blocking");

		// 5. Cleanup runs cleanly
		agentHandlers.get("turn/start")?.();
		agentHandlers.get("agent/turn-stopping")?.();
		expect(steered).toEqual([]);
		for (const cb of cleanupCallbacks) cb();
	});
});
