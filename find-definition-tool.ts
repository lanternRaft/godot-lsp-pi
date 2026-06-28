/**
 * godot_find_definition — Custom Pi Tool
 *
 * Registers a custom tool that lets the LLM query the running Godot editor's LSP
 * to find where a symbol (variable, function, class, signal) is defined. Uses
 * the LSP textDocument/definition request to return the exact file, line, and
 * column of the definition.
 *
 * This is useful when navigating generated GDScript code to understand where a
 * symbol comes from (e.g., jumping to a function definition in an inherited
 * script or built-in class).
 */

import { Type } from "typebox";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { LspManager, type DefinitionLocation } from "./lsp";

// ── Formatting ───────────────────────────────────────────────────────────────

/**
 * Format a DefinitionLocation into a readable snippet for the LLM.
 */
function formatDefinition(loc: DefinitionLocation): string {
	return `**Definition:** \`${loc.uri}\` (line ${loc.line + 1}, character ${loc.character + 1})`;
}

/**
 * Format a "not found" response.
 */
function formatNotFound(): string {
	return "No definition found at the given position. This could mean:\n" +
		"1. The cursor is not on a symbol (try positioning on a variable name, function call, or class reference).\n" +
		"2. The symbol is a built-in Godot construct whose definition is internal to the engine.\n" +
		"3. The file has compilation errors that prevent the LSP from resolving the symbol.";
}

// ── Tool registration ────────────────────────────────────────────────────────

/**
 * Register the `godot_find_definition` custom tool.
 *
 * Must be called from the extension's default export with a shared LspManager.
 */
export function registerFindDefinitionTool(pi: ExtensionAPI, lsp: LspManager): void {
	pi.registerTool({
		name: "godot_find_definition",
		label: "Godot Find Definition",
		description:
			"Find where a symbol is defined in a GDScript file. Given a file path " +
			"(relative to the project root or absolute) and a cursor position (line " +
			"and column), this uses Godot's LSP to jump to the symbol's definition. " +
			"\n\n" +
			"Returns the file URI, line, and character where the symbol under the " +
			"cursor is defined. Works on variables, functions, signals, and class " +
			"references — including definitions in inherited scripts or built-in " +
			"Godot classes.\n" +
			"\n" +
			"If the definition points to a built-in class (e.g., `Node`, `Area2D`), " +
			"the returned URI will be the editor's internal path for that class. Use " +
			"the `godot_api_lookup` tool to get its full API surface.\n" +
			"\n" +
			"Example:\n" +
			"  `godot_find_definition file=\"player.gd\" line=10 character=5`\n" +
			"  Returns where the symbol at `player.gd:10:5` is defined.",
		promptSnippet: "Find where a symbol is defined in GDScript code",
		promptGuidelines: [
			"Use godot_find_definition when you need to understand where a function, variable, or signal is defined.",
			"Specify the file path relative to the project root (e.g., \"player.gd\" not \"/absolute/path/player.gd\").",
			"Line and character numbers are 0-based (matching Godot's LSP convention). Add 1 if your editor shows 1-based positions.",
			"Position the cursor (line/character) directly on the symbol name for best results.",
		],
		parameters: Type.Object({
			file: Type.String({
				description:
					"Path to the GDScript file containing the symbol. Can be relative " +
					"to the project root (e.g., \"player.gd\", \"enemies/boss.gd\") " +
					"or an absolute path.",
			}),
			line: Type.Integer({
				description:
					"0-based line number of the cursor position where the symbol " +
					"is referenced. Line 0 is the first line of the file.",
			}),
			character: Type.Integer({
				description:
					"0-based character offset (column) of the cursor position on " +
					"the given line. Character 0 is the first character of the line.",
			}),
		}),
		async execute(
			_toolCallId: string,
			params: { file: string; line: number; character: number },
			signal: AbortSignal,
			onUpdate: ((update: { content: { type: string; text: string }[] }) => void) | undefined,
			_ctx: ExtensionContext,
		): Promise<{
			content: { type: string; text: string }[];
			details: Record<string, unknown>;
			isError?: boolean;
		}> {
			const filePath = params.file.trim();
			if (!filePath) {
				return {
					content: [{ type: "text", text: "Please provide a file path." }],
					details: { error: "empty file path" },
					isError: true,
				};
			}

			if (params.line < 0) {
				return {
					content: [{ type: "text", text: "Line number must be 0 or greater." }],
					details: { error: "negative line" },
					isError: true,
				};
			}

			if (params.character < 0) {
				return {
					content: [{ type: "text", text: "Character offset must be 0 or greater." }],
					details: { error: "negative character" },
					isError: true,
				};
			}

			try {
				onUpdate?.({
					content: [{ type: "text", text: `Finding definition at ${filePath}:${params.line}:${params.character}...` }],
				});

				const definition = await lsp.findDefinition(
					filePath,
					params.line,
					params.character,
					signal,
				);

				if (!definition) {
					return {
						content: [{ type: "text", text: formatNotFound() }],
						details: {
							found: false,
							file: filePath,
							line: params.line,
							character: params.character,
						},
					};
				}

				return {
					content: [{ type: "text", text: formatDefinition(definition) }],
					details: {
						found: true,
						definitionUri: definition.uri,
						definitionLine: definition.line,
						definitionCharacter: definition.character,
					},
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return {
					content: [{
						type: "text",
						text: `Find definition failed: ${message}\n\n` +
							`Troubleshooting:\n` +
							`1. Make sure Godot Editor is running (or let the tool auto-launch it).\n` +
							`2. Verify the file exists at the given path.\n` +
							`3. Check that the file has no syntax errors preventing LSP analysis.`,
					}],
					details: { error: message, file: filePath, line: params.line, character: params.character },
					isError: true,
				};
			}
		},
	});
}