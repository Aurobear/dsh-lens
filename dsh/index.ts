import {
	analyzeFile,
	createMcpHost,
	effectiveConfig,
	moduleReport,
	projectReport,
	projectScan,
	readEnclosing,
	readSymbol,
	renderCompactSymbolSearch,
	renderModuleReportPreset,
	renderTextProjectReport,
	resolveModuleReportPreset,
	symbolSearch,
} from "../clients/lens-engine.js";
import { peekLSPService } from "../clients/lsp/capabilities.js";
import {
	BlockerTracker,
	type DshExecLike,
	extractExecArgs,
	extractExecToolName,
	extractTargetPath,
	formatAnalyzeSummary,
	isEditOrWriteToolCall,
	isGitCommitCommand,
	isReadToolCall,
	ReadGuardTracker,
	resolveDshCwd,
} from "./adapter.js";

export const name = "dsh-lens";
export const inject = ["tools"];

interface CordisToolContext {
	agent?: {
		session?: {
			header?: {
				cwd?: string;
			};
		};
	};
}

interface CordisAgentLike {
	ctx: CordisContextLike;
	steer(message: string): void;
}

interface CordisContextLike {
	tools?: {
		register(tool: Record<string, unknown>): () => void;
	};
	// biome-ignore lint/suspicious/noExplicitAny: Cordis event listeners have event-specific arities.
	on?(event: string, listener: (...args: any[]) => unknown): () => void;
	effect?(fn: () => (() => void) | void): () => void;
}

function textToolOutput() {
	return {
		schema: { type: "string" },
		render: (_args: unknown, value: unknown) => [
			{ type: "text", text: String(value ?? "") },
		],
	};
}

/**
 * JSON Schema keywords that could appear at the root of a parameter schema.
 *
 * Used to tell pi's per-property shorthand apart from an already-compiled schema:
 * a map whose keys are all unknown-to-JSON-Schema names is a property map; anything
 * that mentions a keyword is passed through untouched.
 */
const PARAMETER_SCHEMA_KEYWORDS = new Set([
	"$ref",
	"$schema",
	"additionalProperties",
	"allOf",
	"anyOf",
	"const",
	"default",
	"definitions",
	"dependentRequired",
	"description",
	"else",
	"enum",
	"examples",
	"format",
	"if",
	"items",
	"maxItems",
	"maxLength",
	"maximum",
	"minItems",
	"minLength",
	"minimum",
	"not",
	"nullable",
	"oneOf",
	"pattern",
	"patternProperties",
	"properties",
	"required",
	"then",
	"title",
	"type",
	"uniqueItems",
]);

/**
 * Compile pi's per-property parameter shorthand into an object-rooted JSON Schema.
 *
 * dsh forwards `parameters` to the model provider as a raw JSON Schema and does not
 * compile it (that only happens inside its own `defineTool()`), so a bare property map
 * reaches the wire as-is. Strict OpenAI-compatible gateways then reject the whole
 * request with "function.parameters must be an object". Per-property `required: true`
 * becomes the schema's `required` array; an empty list is omitted, matching dsh.
 *
 * Non-object input and anything that already looks like a compiled schema are returned
 * unchanged, so a future call site that passes a real schema is not double-wrapped.
 *
 * @param spec - declared parameters, either pi shorthand or a JSON Schema.
 * @returns An object-rooted JSON Schema, or `spec` untouched when it is not shorthand.
 */
function parametersToJsonSchema(spec: unknown): unknown {
	if (spec === null || typeof spec !== "object" || Array.isArray(spec))
		return spec;
	const entries = Object.entries(spec as Record<string, unknown>);
	if (entries.length === 0) return spec;
	const isPlainObject = (value: unknown) =>
		value !== null && typeof value === "object" && !Array.isArray(value);
	const isPropertyMap = entries.every(
		([key, value]) =>
			!PARAMETER_SCHEMA_KEYWORDS.has(key) && isPlainObject(value),
	);
	if (!isPropertyMap) return spec;

	const properties: Record<string, unknown> = {};
	const required: string[] = [];
	for (const [name, raw] of entries) {
		const { required: marked, ...property } = raw as Record<string, unknown>;
		properties[name] = property;
		if (marked === true) required.push(name);
	}
	return {
		type: "object",
		properties,
		...(required.length > 0 ? { required } : {}),
	};
}

function registerLensTools(ctx: CordisContextLike): Array<() => void> {
	if (!ctx.tools) return [];
	const disposers: Array<() => void> = [];
	const reg = (tool: Record<string, unknown>) => {
		if (!ctx.tools) return;
		disposers.push(
			ctx.tools.register({
				...tool,
				parameters: parametersToJsonSchema(tool.parameters),
			}),
		);
	};

	reg({
		name: "symbol_search",
		description:
			"Search files and symbols in the project by identifier or keywords.",
		timeoutMs: 30_000,
		isConcurrencySafe: () => true,
		parameters: {
			query: {
				type: "string",
				required: true,
				description: "Identifier or keyword query.",
			},
			lang: { type: "string", description: "Optional language filter." },
			limit: { type: "integer", description: "Max files to return." },
			cwd: { type: "string", description: "Optional workspace directory." },
		},
		output: textToolOutput(),
		async execute(args: Record<string, unknown>, execCtx?: CordisToolContext) {
			const cwd = resolveDshCwd(execCtx, args.cwd);
			const limit = typeof args.limit === "number" ? args.limit : 20;
			const res = await symbolSearch(
				String(args.query ?? ""),
				cwd,
				limit,
				typeof args.lang === "string" ? { lang: args.lang } : {},
			);
			return renderCompactSymbolSearch(res, { cwd });
		},
	});

	reg({
		name: "project_report",
		description: "Orient in a project before choosing files to read.",
		timeoutMs: 30_000,
		isConcurrencySafe: () => true,
		parameters: {
			cwd: { type: "string", description: "Optional workspace directory." },
			detail: {
				type: "string",
				description: "Detail level: summary or full.",
			},
		},
		output: textToolOutput(),
		async execute(args: Record<string, unknown>, execCtx?: CordisToolContext) {
			const cwd = resolveDshCwd(execCtx, args.cwd);
			const report = await projectReport(cwd);
			return renderTextProjectReport(report);
		},
	});

	reg({
		name: "module_report",
		description:
			"Outline exports, functions, and structure of a source file before reading bodies.",
		timeoutMs: 30_000,
		isConcurrencySafe: () => true,
		parameters: {
			path: { type: "string", required: true, description: "File path." },
			preset: {
				type: "string",
				description: "Optional preset: compact, standard, or detailed.",
			},
			cwd: { type: "string", description: "Optional workspace directory." },
		},
		output: textToolOutput(),
		async execute(args: Record<string, unknown>, execCtx?: CordisToolContext) {
			const cwd = resolveDshCwd(execCtx, args.cwd);
			const filePath = extractTargetPath(args, cwd);
			if (!filePath) return "module_report: error: path is required.";
			const preset = resolveModuleReportPreset(
				typeof args.preset === "string" ? args.preset : undefined,
			);
			const report = await moduleReport(filePath, cwd);
			return renderModuleReportPreset(report, preset);
		},
	});

	reg({
		name: "read_symbol",
		description: "Read one symbol's body instead of the whole file.",
		timeoutMs: 30_000,
		isConcurrencySafe: () => true,
		parameters: {
			path: { type: "string", required: true, description: "File path." },
			symbol: {
				type: "string",
				required: true,
				description: "Symbol name to read.",
			},
			cwd: { type: "string", description: "Optional workspace directory." },
		},
		output: textToolOutput(),
		async execute(args: Record<string, unknown>, execCtx?: CordisToolContext) {
			const cwd = resolveDshCwd(execCtx, args.cwd);
			const filePath = extractTargetPath(args, cwd);
			if (!filePath) return "read_symbol: error: path is required.";
			const result = await readSymbol(filePath, String(args.symbol ?? ""), cwd);
			return JSON.stringify(result, null, 2);
		},
	});

	reg({
		name: "read_enclosing",
		description: "Read the enclosing symbol or block around a 1-based line.",
		timeoutMs: 30_000,
		isConcurrencySafe: () => true,
		parameters: {
			path: { type: "string", required: true, description: "File path." },
			line: {
				type: "integer",
				required: true,
				description: "1-based line number.",
			},
			cwd: { type: "string", description: "Optional workspace directory." },
		},
		output: textToolOutput(),
		async execute(args: Record<string, unknown>, execCtx?: CordisToolContext) {
			const cwd = resolveDshCwd(execCtx, args.cwd);
			const filePath = extractTargetPath(args, cwd);
			if (!filePath) return "read_enclosing: error: path is required.";
			const line = typeof args.line === "number" ? args.line : 1;
			const result = await readEnclosing(filePath, line, cwd);
			return JSON.stringify(result, null, 2);
		},
	});

	reg({
		name: "lens_diagnostics",
		description:
			"Run diagnostics across a path or project using pi-lens analyzers and LSP.",
		timeoutMs: 60_000,
		isConcurrencySafe: () => true,
		parameters: {
			path: { type: "string", description: "Optional file path to analyze." },
			cwd: { type: "string", description: "Optional workspace directory." },
		},
		output: textToolOutput(),
		async execute(args: Record<string, unknown>, execCtx?: CordisToolContext) {
			const cwd = resolveDshCwd(execCtx, args.cwd);
			const filePath = extractTargetPath(args, cwd);
			if (filePath) {
				const res = await analyzeFile(filePath, cwd);
				return JSON.stringify(res, null, 2);
			}
			const scan = await projectScan(cwd);
			return JSON.stringify(scan, null, 2);
		},
	});

	reg({
		name: "effective_config",
		description:
			"Explain resolved pi-lens configuration and active LSP/linters.",
		timeoutMs: 15_000,
		isConcurrencySafe: () => true,
		parameters: {
			path: { type: "string", description: "Optional file path." },
			cwd: { type: "string", description: "Optional workspace directory." },
		},
		output: textToolOutput(),
		async execute(args: Record<string, unknown>, execCtx?: CordisToolContext) {
			const cwd = resolveDshCwd(execCtx, args.cwd);
			const filePath = extractTargetPath(args, cwd);
			const view = await effectiveConfig({
				cwd,
				...(filePath ? { filePath } : {}),
			});
			return JSON.stringify(view, null, 2);
		},
	});

	return disposers;
}

export function apply(ctx: CordisContextLike): void {
	const readTracker = new ReadGuardTracker();
	const blockerTracker = new BlockerTracker();
	const toolDisposers = registerLensTools(ctx);
	const hookDisposers: Array<() => void> = [];
	let steeredThisTurn = false;

	if (typeof ctx.on === "function") {
		hookDisposers.push(
			ctx.on(
				"tools/pre-execute",
				async (execRaw: unknown, next: () => Promise<unknown>) => {
					const exec = (execRaw ?? {}) as DshExecLike;
					const toolName = extractExecToolName(exec);
					const args = extractExecArgs(exec);
					const cwd = resolveDshCwd(exec);
					const host = createMcpHost(undefined, cwd);

					if (
						host.getFlag("lensGuard") !== false &&
						isGitCommitCommand(toolName, args)
					) {
						if (blockerTracker.hasBlockers()) {
							const lines = blockerTracker.summaryLines().join("\n");
							return {
								kind: "deny",
								reason: `[dsh-lens] Blocked git commit due to unresolved blocking diagnostics:\n${lines}`,
							};
						}
					}

					if (host.getFlag("readGuard") !== false) {
						const { requiresPriorRead } = isEditOrWriteToolCall(toolName, args);
						if (requiresPriorRead) {
							const target = extractTargetPath(args, cwd);
							if (target && readTracker.shouldBlockEdit(target)) {
								return {
									kind: "deny",
									reason: `[dsh-lens] Read-guard: read ${target} before editing it.`,
								};
							}
						}
					}

					return next();
				},
			),
		);

		hookDisposers.push(
			ctx.on(
				"tools/post-execute",
				async (
					execRaw: unknown,
					_result: unknown,
					next: () => Promise<Record<string, unknown> | undefined>,
				) => {
					const decision = (await next()) ?? { kind: "accept" };
					const exec = (execRaw ?? {}) as DshExecLike;
					const toolName = extractExecToolName(exec);
					const args = extractExecArgs(exec);
					const cwd = resolveDshCwd(exec);
					const target = extractTargetPath(args, cwd);

					if (target && isReadToolCall(toolName, args)) {
						readTracker.recordRead(target);
					}

					const { isMutation } = isEditOrWriteToolCall(toolName, args);
					if (target && isMutation) {
						readTracker.recordRead(target);
						try {
							const res = await analyzeFile(target, cwd);
							blockerTracker.update(target, res);
							const summary = formatAnalyzeSummary(res, cwd);
							if (summary) {
								const existing = Array.isArray(decision.additionalContexts)
									? decision.additionalContexts
									: [];
								return {
									...decision,
									additionalContexts: [
										...existing,
										{
											role: "user",
											content: [{ type: "text", text: summary }],
										},
									],
								};
							}
						} catch {
							// 诊断失败不破坏主工具调用结果。
						}
					}

					return decision;
				},
			),
		);

		hookDisposers.push(
			ctx.on("agent/created", (payloadRaw: unknown) => {
				const payload = payloadRaw as { agent?: CordisAgentLike } | undefined;
				const agent = payload?.agent;
				if (!agent || typeof agent.ctx?.on !== "function") return;
				const offTurnStart = agent.ctx.on("turn/start", () => {
					steeredThisTurn = false;
				});
				const offTurnStop = agent.ctx.on("agent/turn-stopping", () => {
					if (!steeredThisTurn && blockerTracker.hasBlockers()) {
						steeredThisTurn = true;
						const lines = blockerTracker.summaryLines().join("\n");
						agent.steer(
							`[dsh-lens] Unresolved blocking diagnostics remain:\n${lines}`,
						);
					}
				});
				hookDisposers.push(offTurnStart, offTurnStop);
			}),
		);
	}

	if (typeof ctx.effect === "function") {
		ctx.effect(() => () => {
			for (const dispose of [...toolDisposers, ...hookDisposers]) {
				try {
					dispose();
				} catch {
					// 忽略单个清理异常，确保全部资源释放。
				}
			}
			readTracker.clear();
			blockerTracker.clear();
			const lsp = peekLSPService();
			if (lsp && typeof lsp.shutdown === "function") {
				void lsp.shutdown();
			}
		});
	}
}
