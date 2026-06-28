/**
 * godot_api_lookup — Custom Pi Tool
 *
 * Registers a custom tool that lets the LLM query the running Godot editor's LSP
 * for accurate API information: class methods, signals, properties, enums,
 * method signatures, and workspace symbol search.
 *
 * This eliminates the #1 source of errors in LLM-generated GDScript code:
 * hallucinated or incorrect Godot API usage.
 */

import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { LspManager, SymbolKind, type ClassAPI } from "./lsp";

// ── Formatting helpers ───────────────────────────────────────────────────────

/**
 * Format a ClassAPI result into a readable text block for the LLM.
 */
function formatClassAPI(api: ClassAPI): string {
	const lines: string[] = [];

	lines.push(`## ${api.className} API`);
	if (api.inheritance.length > 1) {
		lines.push(`**Inherits:** ${api.inheritance.join(" > ")}`);
	}
	lines.push("");

	if (api.classDescription) {
		lines.push(api.classDescription);
		lines.push("");
	}

	if (api.methods.length > 0) {
		lines.push(`### Methods (${api.methods.length})`);
		for (const m of api.methods) {
			const docLine = m.documentation ? ` — ${m.documentation.split("\n")[0]}` : "";
			lines.push(`- \`${m.label}\`` + (m.detail ? ` → \`${m.detail}\`` : "") + docLine);
		}
		lines.push("");
	}

	if (api.properties.length > 0) {
		lines.push(`### Properties (${api.properties.length})`);
		for (const p of api.properties) {
			const docLine = p.documentation ? ` — ${p.documentation.split("\n")[0]}` : "";
			lines.push(`- \`${p.label}\`` + (p.detail ? ` : \`${p.detail}\`` : "") + docLine);
		}
		lines.push("");
	}

	if (api.signals.length > 0) {
		lines.push(`### Signals (${api.signals.length})`);
		for (const s of api.signals) {
			const docLine = s.documentation ? ` — ${s.documentation.split("\n")[0]}` : "";
			lines.push(`- \`${s.label}\`` + docLine);
		}
		lines.push("");
	}

	if (api.enums.length > 0) {
		lines.push(`### Enums (${api.enums.length})`);
		for (const e of api.enums) {
			lines.push(`- \`${e.label}\``);
		}
		lines.push("");
	}

	if (api.constants.length > 0) {
		lines.push(`### Constants (${api.constants.length})`);
		for (const c of api.constants) {
			lines.push(`- \`${c.label}\``);
		}
		lines.push("");
	}

	// Truncate if very long
	const text = lines.join("\n");
	if (text.length > 8000) {
		return text.slice(0, 7980) + "\n\n... [result truncated: API surface is very large]";
	}
	return text;
}

/**
 * Format a MethodSignature into readable text.
 */
function formatMethodSignature(sig: { className: string; methodName: string; signature: string; returnType: string; documentation: string }): string {
	const lines: string[] = [];
	lines.push(`## ${sig.className}.${sig.methodName}`);
	lines.push(`**Signature:** \`${sig.signature}\``);
	lines.push(`**Return type:** \`${sig.returnType}\``);
	lines.push("");
	if (sig.documentation) {
		lines.push(sig.documentation);
	}
	return lines.join("\n");
}

/**
 * Format symbol search results.
 */
function formatSearchResults(results: Array<{ name: string; kind: SymbolKind; containerName: string; detail: string }>): string {
	if (results.length === 0) {
		return "No symbols found matching the query.";
	}

	const lines: string[] = [];
	lines.push(`Found ${results.length} symbol(s):`);
	lines.push("");

	for (const r of results) {
		const kindLabel = r.kind;
		const container = r.containerName ? ` (in ${r.containerName})` : "";
		const detail = r.detail ? ` — ${r.detail}` : "";
		lines.push(`- \`${r.name}\` [${kindLabel}]${container}${detail}`);
	}

	return lines.join("\n");
}

// ── Truncation ───────────────────────────────────────────────────────────────

/**
 * Truncate text for tool output. Keeps first maxLines lines and informs
 * the LLM when truncation occurs.
 */
function truncateText(text: string, maxLines = 500, maxBytes = 30_000): string {
	const lines = text.split("\n");
	if (lines.length <= maxLines && Buffer.byteLength(text, "utf8") <= maxBytes) {
		return text;
	}

	let result = "";
	let byteCount = 0;
	let lineCount = 0;

	for (const line of lines) {
		const lineBytes = Buffer.byteLength(line + "\n", "utf8");
		if (lineCount >= maxLines || byteCount + lineBytes > maxBytes) break;
		result += line + "\n";
		byteCount += lineBytes;
		lineCount++;
	}

	result += `\n[... ${lines.length - lineCount} more lines omitted (total: ${lines.length} lines, `;
	result += `truncated to ~${maxLines} lines / ~${Math.round(maxBytes / 1024)}KB)]`;

	return result;
}

// ── Tool registration ────────────────────────────────────────────────────────

/**
 * Register the `godot_api_lookup` custom tool.
 *
 * Must be called from the extension's default export with a shared LspManager.
 */
export function registerApiLookupTool(pi: ExtensionAPI, lsp: LspManager): void {
	pi.registerTool({
		name: "godot_api_lookup",
		label: "Godot API Lookup",
		description:
			"Query the running Godot editor's built-in LSP server for accurate API " +
			"information about Godot classes, methods, signals, and properties. " +
			"\n\n" +
			"Use this tool BEFORE writing code that uses a Godot API you're uncertain about. " +
			"It returns real data from the engine — not approximations or training-data guesses. " +
			"\n\n" +
			"Three query modes:" +
			"\n" +
			"- `kind: \"class\"` — Get the full API surface of a class: all methods, properties, " +
			"signals, enums, and constants with their signatures and documentation. " +
			"Example: `godot_api_lookup query=\"RigidBody2D\" kind=\"class\"`" +
			"\n" +
			"- `kind: \"method\"` — Get the exact signature, return type, and documentation " +
			"for a specific method on a class. " +
			"Example: `godot_api_lookup query=\"RigidBody2D.add_force\" kind=\"method\"`" +
			"\n" +
			"- `kind: \"search\"` — Search for symbols across the Godot API. " +
			"Example: `godot_api_lookup query=\"collision\" kind=\"search\"`",
		promptSnippet: "Look up accurate Godot class methods, signals, properties, and API signatures",
		promptGuidelines: [
			"Use godot_api_lookup BEFORE writing code that references a Godot class, method, signal, or property you are uncertain about.",
			"Use `kind: \"class\"` to get a full class API reference (methods, signals, properties, enums, constants).",
			"Use `kind: \"method\"` to verify a specific method's signature before calling it.",
			"Use `kind: \"search\"` to find the correct class or symbol name when you only know part of it.",
			"Do NOT guess or hallucinate Godot API method signatures — use godot_api_lookup to get the real ones.",
		],
		parameters: Type.Object({
			query: Type.String({
				description:
					"What to look up. For `class`: the exact Godot class name (e.g., \"RigidBody2D\", \"Area2D\", \"AnimationPlayer\"). " +
					"For `method`: \"ClassName.methodName\" (e.g., \"RigidBody2D.add_force\"). " +
					"For `search`: any text to search for across Godot symbols (e.g., \"collision\", \"animation\").",
			}),
			kind: StringEnum(["class", "method", "search"] as const, {
				description:
					"The type of lookup to perform. " +
					"`class` — full API surface of a class. " +
					"`method` — exact signature of one method. " +
					"`search` — symbol search across the Godot API.",
			}),
		}),
		async execute(
			_toolCallId: string,
			params: { query: string; kind: "class" | "method" | "search" },
			signal: AbortSignal,
			onUpdate: ((update: { content: { type: string; text: string }[] }) => void) | undefined,
			_ctx: ExtensionContext,
		): Promise<{
			content: { type: string; text: string }[];
			details: Record<string, unknown>;
			isError?: boolean;
		}> {
			const query = params.query.trim();
			if (!query) {
				return {
					content: [{ type: "text", text: "Please provide a query. See the tool description for usage." }],
					details: { error: "empty query" },
					isError: true,
				};
			}

			try {
				switch (params.kind) {
					case "class": {
						onUpdate?.({ content: [{ type: "text", text: `Querying Godot API for class "${query}"...` }] });
						const api = await lsp.lookupClassAPI(query, signal);
						if (api.methods.length === 0 && api.properties.length === 0 && api.signals.length === 0) {
							return {
								content: [{
									type: "text",
									text: `No API information found for class "${query}".\n\n` +
										`This could mean:\n` +
										`1. The class name is misspelled (Godot class names are case-sensitive).\n` +
										`2. The class doesn't exist in this Godot version.\n` +
										`3. The LSP connection is still initializing.\n\n` +
										`Try using \`kind: "search"\` to find the correct name.`,
								}],
								details: { found: false, className: query },
								isError: true,
							};
						}
						const formatted = formatClassAPI(api);
						const truncated = truncateText(formatted);
						return {
							content: [{ type: "text", text: truncated }],
							details: {
								found: true,
								className: query,
								methodCount: api.methods.length,
								propertyCount: api.properties.length,
								signalCount: api.signals.length,
								inheritance: api.inheritance,
							},
						};
					}

					case "method": {
						// Parse "ClassName.methodName"
						const dotIndex = query.lastIndexOf(".");
						if (dotIndex === -1 || dotIndex === 0 || dotIndex === query.length - 1) {
							return {
								content: [{
									type: "text",
									text: `Invalid method query "${query}". Use format "ClassName.methodName" (e.g., "RigidBody2D.add_force").`,
								}],
								details: { error: "invalid method query format" },
								isError: true,
							};
						}
						const className = query.slice(0, dotIndex);
						const methodName = query.slice(dotIndex + 1);

						onUpdate?.({
							content: [{ type: "text", text: `Looking up "${className}.${methodName}"...` }],
						});

						const sig = await lsp.lookupMethodSignature(className, methodName, signal);
						if (!sig) {
							return {
								content: [{
									type: "text",
									text: `Could not find signature for "${className}.${methodName}".\n\n` +
										`This could mean:\n` +
										`1. The class name is incorrect.\n` +
										`2. The method doesn't exist on this class.\n` +
										`3. It's inherited from a parent class (try the parent class name).\n\n` +
										`Try \`kind: "class"\` with the class name to see all available methods.`,
								}],
								details: { found: false, className, methodName },
								isError: true,
							};
						}
						return {
							content: [{ type: "text", text: formatMethodSignature(sig) }],
							details: {
								found: true,
								className: sig.className,
								methodName: sig.methodName,
								signature: sig.signature,
								returnType: sig.returnType,
							},
						};
					}

					case "search": {
						onUpdate?.({ content: [{ type: "text", text: `Searching Godot symbols for "${query}"...` }] });
						const results = await lsp.searchSymbols(query, signal);
						const formatted = formatSearchResults(results);
						const truncated = truncateText(formatted);
						return {
							content: [{ type: "text", text: truncated }],
							details: {
								found: results.length > 0,
								query,
								resultCount: results.length,
							},
						};
					}

					default:
						return {
							content: [{ type: "text", text: `Unknown query kind "${params.kind}". Use "class", "method", or "search".` }],
							details: { error: "unknown kind" },
							isError: true,
						};
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return {
					content: [{
						type: "text",
						text: `Godot API lookup failed: ${message}\n\n` +
							`Troubleshooting:\n` +
							`1. Make sure Godot Editor is running (or let the tool auto-launch it).\n` +
							`2. Check that a project.godot exists in the project root.\n` +
							`3. Try again — the LSP might still be initializing.`,
					}],
					details: { error: message, query, kind: params.kind },
					isError: true,
				};
			}
		},
	});
}