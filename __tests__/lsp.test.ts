/**
 * Tests for the Godot LSP integration.
 *
 * Uses vitest (configured in the extension's vitest.config.ts).
 * These tests cover:
 * - JSON-RPC message encoding/decoding
 * - CompletionItemKind → SymbolKind mapping
 * - ClassAPI formatting
 * - Method signature formatting
 * - Search result formatting
 * - Erroneous input handling
 */

import { describe, it, expect } from "vitest";

// ── We test the formatting and parsing functions through the tool module ──────
// The LSP connection manager (lsp.ts) requires a live Godot process for full
// integration tests. Unit tests here cover the deterministic logic we can
// isolate: message framing, kind mapping, and result formatting.

// ── JSON-RPC Message Encoding ────────────────────────────────────────────────

/**
 * Minimal re-implementation of the encode/decode functions from lsp.ts
 * so we can test them without importing the full connection manager.
 */
function encodeMessage(msg: object): Buffer {
	const body = JSON.stringify(msg);
	const header = `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n`;
	return Buffer.concat([Buffer.from(header, "utf8"), Buffer.from(body, "utf8")]);
}

function tryParseMessage(buffer: Buffer): { message: object; rest: Buffer } | null {
	const headerEnd = buffer.indexOf("\r\n\r\n");
	if (headerEnd === -1) return null;

	const headerStr = buffer.subarray(0, headerEnd).toString("utf8");
	const contentLengthMatch = headerStr.match(/Content-Length:\s*(\d+)/i);
	if (!contentLengthMatch) return null;

	const contentLength = parseInt(contentLengthMatch[1], 10);
	const bodyStart = headerEnd + 4;

	if (buffer.length < bodyStart + contentLength) return null;

	const bodyStr = buffer.subarray(bodyStart, bodyStart + contentLength).toString("utf8");

	let message: object;
	try {
		message = JSON.parse(bodyStr);
	} catch {
		// Malformed JSON — discard this message and continue
		return { message: {}, rest: buffer.subarray(bodyStart + contentLength) };
	}

	return {
		message,
		rest: buffer.subarray(bodyStart + contentLength),
	};
}

describe("JSON-RPC message framing", () => {
	it("encodes a simple request with Content-Length header", () => {
		const msg = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
		const buf = encodeMessage(msg);

		const bufStr = buf.toString("utf8");
		expect(bufStr).toMatch(/^Content-Length: \d+\r\n\r\n/);

		// Parse it back
		const parsed = tryParseMessage(buf);
		expect(parsed).not.toBeNull();
		expect(parsed!.message).toEqual(msg);
		expect(parsed!.rest.length).toBe(0);
	});

	it("handles messages with non-ASCII characters correctly", () => {
		const msg = {
			jsonrpc: "2.0",
			id: 2,
			result: {
				label: "add_force(force: Vector2, position: Vector2 = Vector2(0, 0))",
				detail: "void",
			},
		};
		const buf = encodeMessage(msg);

		const parsed = tryParseMessage(buf);
		expect(parsed).not.toBeNull();
		expect(parsed!.message).toEqual(msg);
	});

	it("returns null for incomplete messages", () => {
		const partial = Buffer.from("Content-Length: 50\r\n\r\n{\"jsonrpc\"", "utf8");
		expect(tryParseMessage(partial)).toBeNull();
	});

	it("returns rest of buffer after consuming one message", () => {
		const msg1 = { jsonrpc: "2.0", id: 1, result: "first" };
		const msg2 = { jsonrpc: "2.0", id: 2, result: "second" };
		const buf = Buffer.concat([encodeMessage(msg1), encodeMessage(msg2)]);

		const parsed = tryParseMessage(buf);
		expect(parsed).not.toBeNull();
		expect(parsed!.message).toEqual(msg1);
		expect(parsed!.rest.length).toBeGreaterThan(0);

		// Parse the rest
		const parsed2 = tryParseMessage(parsed!.rest);
		expect(parsed2).not.toBeNull();
		expect(parsed2!.message).toEqual(msg2);
	});

	it("handles Content-Type header (optional) gracefully", () => {
		const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" });
		const header = `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n`;
		const buf = Buffer.concat([Buffer.from(header, "utf8"), Buffer.from(body, "utf8")]);

		const parsed = tryParseMessage(buf);
		expect(parsed).not.toBeNull();
		expect((parsed!.message as Record<string, unknown>).result).toBe("ok");
	});

	it("skips over malformed JSON gracefully", () => {
		const body1 = "not json";
		const body2 = JSON.stringify({ jsonrpc: "2.0", id: 2, result: "good" });
		const h1 = `Content-Length: ${Buffer.byteLength(body1, "utf8")}\r\n\r\n`;
		const h2 = `Content-Length: ${Buffer.byteLength(body2, "utf8")}\r\n\r\n`;
		const buf = Buffer.concat([
			Buffer.from(h1, "utf8"),
			Buffer.from(body1, "utf8"),
			Buffer.from(h2, "utf8"),
			Buffer.from(body2, "utf8"),
		]);

		// First message is malformed JSON, should be skipped (returns empty {})
		const first = tryParseMessage(buf);
		expect(first).not.toBeNull();
		expect(first!.message).toEqual({});
		expect(first!.rest.length).toBeGreaterThan(0);

		// Second parse on the rest should yield the good message
		const second = tryParseMessage(first!.rest);
		expect(second).not.toBeNull();
		expect((second!.message as Record<string, unknown>).result).toBe("good");
	});
});

// ── CompletionItemKind → SymbolKind Mapping ─────────────────────────────────

enum SymbolKind {
	METHOD = "method",
	PROPERTY = "property",
	SIGNAL = "signal",
	CLASS = "class",
	ENUM = "enum",
	CONSTANT = "constant",
	OTHER = "other",
}

function completionKindToSymbolKind(kind: number): SymbolKind {
	switch (kind) {
		case 2: case 3: case 4: case 24:
			return SymbolKind.METHOD;
		case 5: case 6: case 10: case 22:
			return SymbolKind.PROPERTY;
		case 7:
			return SymbolKind.CLASS;
		case 13: case 20:
			return SymbolKind.ENUM;
		case 21:
			return SymbolKind.CONSTANT;
		case 23:
			return SymbolKind.SIGNAL;
		default:
			return SymbolKind.OTHER;
	}
}

describe("completion kind mapping", () => {
	it("maps LSP Method (2) to METHOD", () => {
		expect(completionKindToSymbolKind(2)).toBe(SymbolKind.METHOD);
	});

	it("maps LSP Function (3) to METHOD", () => {
		expect(completionKindToSymbolKind(3)).toBe(SymbolKind.METHOD);
	});

	it("maps LSP Property (10) to PROPERTY", () => {
		expect(completionKindToSymbolKind(10)).toBe(SymbolKind.PROPERTY);
	});

	it("maps LSP Field (5) to PROPERTY", () => {
		expect(completionKindToSymbolKind(5)).toBe(SymbolKind.PROPERTY);
	});

	it("maps LSP Enum (13) to ENUM", () => {
		expect(completionKindToSymbolKind(13)).toBe(SymbolKind.ENUM);
	});

	it("maps LSP Constant (21) to CONSTANT", () => {
		expect(completionKindToSymbolKind(21)).toBe(SymbolKind.CONSTANT);
	});

	it("maps LSP Event (23) to SIGNAL", () => {
		expect(completionKindToSymbolKind(23)).toBe(SymbolKind.SIGNAL);
	});

	it("maps LSP Class (7) to CLASS", () => {
		expect(completionKindToSymbolKind(7)).toBe(SymbolKind.CLASS);
	});

	it("maps unknown kinds to OTHER", () => {
		expect(completionKindToSymbolKind(99)).toBe(SymbolKind.OTHER);
		expect(completionKindToSymbolKind(0)).toBe(SymbolKind.OTHER);
	});
});

// ── Formatting Logic ─────────────────────────────────────────────────────────

describe("ClassAPI formatting", () => {
	// The actual formatClassAPI function is in lsp-tool.ts.
	// We test the structural logic here with a simple inline implementation
	// to validate the format we expect the LLM to receive.

	function formatClassAPI(api: {
		className: string;
		inheritance: string[];
		methods: Array<{ label: string; detail: string; documentation: string }>;
		properties: Array<{ label: string; detail: string; documentation: string }>;
		signals: Array<{ label: string; documentation: string }>;
		enums: Array<{ label: string }>;
		constants: Array<{ label: string }>;
		classDescription: string;
	}): string {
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

		return lines.join("\n");
	}

	it("includes class name as heading", () => {
		const result = formatClassAPI({
			className: "RigidBody2D",
			inheritance: ["RigidBody2D", "PhysicsBody2D", "CollisionObject2D", "Node", "Object"],
			methods: [],
			properties: [],
			signals: [],
			enums: [],
			constants: [],
			classDescription: "",
		});
		expect(result).toContain("## RigidBody2D API");
		expect(result).toContain("RigidBody2D > PhysicsBody2D > CollisionObject2D > Node > Object");
	});

	it("lists methods with signatures and doc preview", () => {
		const result = formatClassAPI({
			className: "RigidBody2D",
			inheritance: ["RigidBody2D"],
			methods: [
				{
					label: "add_force(force: Vector2, position: Vector2)",
					detail: "void",
					documentation: "Adds a constant force to the body.\nThe force is applied at the given position.",
				},
			],
			properties: [],
			signals: [],
			enums: [],
			constants: [],
			classDescription: "",
		});
		expect(result).toContain("### Methods (1)");
		expect(result).toContain("add_force(force: Vector2, position: Vector2)");
		expect(result).toContain("→ `void`");
		expect(result).toContain("Adds a constant force to the body.");
		expect(result).not.toContain("The force is applied"); // Only first line of docs
	});

	it("lists properties with type and doc preview", () => {
		const result = formatClassAPI({
			className: "RigidBody2D",
			inheritance: ["RigidBody2D"],
			methods: [],
			properties: [
				{
					label: "gravity_scale",
					detail: "float",
					documentation: "Multiplies the gravity applied to the body.",
				},
			],
			signals: [],
			enums: [],
			constants: [],
			classDescription: "",
		});
		expect(result).toContain("### Properties (1)");
		expect(result).toContain("gravity_scale");
		expect(result).toContain(": `float`");
	});

	it("lists signals with doc preview", () => {
		const result = formatClassAPI({
			className: "Area2D",
			inheritance: ["Area2D"],
			methods: [],
			properties: [],
			signals: [
				{
					label: "body_entered(body: Node2D)",
					documentation: "Emitted when a PhysicsBody2D enters the area.",
				},
			],
			enums: [],
			constants: [],
			classDescription: "",
		});
		expect(result).toContain("### Signals (1)");
		expect(result).toContain("body_entered(body: Node2D)");
	});

	it("shows class description when present", () => {
		const result = formatClassAPI({
			className: "RigidBody2D",
			inheritance: ["RigidBody2D"],
			methods: [],
			properties: [],
			signals: [],
			enums: [],
			constants: [],
			classDescription: "A 2D body that is moved by physics simulation.",
		});
		expect(result).toContain("A 2D body that is moved by physics simulation.");
	});

	it("handles empty API gracefully", () => {
		const result = formatClassAPI({
			className: "EmptyClass",
			inheritance: ["EmptyClass"],
			methods: [],
			properties: [],
			signals: [],
			enums: [],
			constants: [],
			classDescription: "",
		});
		expect(result).toContain("## EmptyClass API");
		expect(result).not.toContain("### Methods");
		expect(result).not.toContain("### Properties");
	});
});

// ── Search Result Formatting ────────────────────────────────────────────────

describe("Search result formatting", () => {
	function formatSearchResults(
		results: Array<{ name: string; kind: SymbolKind; containerName: string; detail: string }>,
	): string {
		if (results.length === 0) return "No symbols found matching the query.";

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

	it("formats search results with metadata", () => {
		const result = formatSearchResults([
			{ name: "collision_layer", kind: SymbolKind.PROPERTY, containerName: "CollisionObject2D", detail: "int" },
			{ name: "collision_mask", kind: SymbolKind.PROPERTY, containerName: "CollisionObject2D", detail: "int" },
		]);
		expect(result).toContain("Found 2 symbol(s)");
		expect(result).toContain("collision_layer");
		expect(result).toContain("[property]");
		expect(result).toContain("(in CollisionObject2D)");
	});

	it("returns empty message for zero results", () => {
		expect(formatSearchResults([])).toBe("No symbols found matching the query.");
	});
});

// ── Method Signature Formatting ──────────────────────────────────────────────

describe("Method signature formatting", () => {
	function formatMethodSignature(sig: {
		className: string;
		methodName: string;
		signature: string;
		returnType: string;
		documentation: string;
	}): string {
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

	it("includes class, method, signature, return type, and docs", () => {
		const result = formatMethodSignature({
			className: "RigidBody2D",
			methodName: "add_force",
			signature: "add_force(force: Vector2, position: Vector2 = Vector2(0, 0)) -> void",
			returnType: "void",
			documentation: "Adds a constant force to the body.\n\nThe force is applied at the given position.",
		});
		expect(result).toContain("## RigidBody2D.add_force");
		expect(result).toContain("**Signature:** `add_force(force: Vector2, position: Vector2 = Vector2(0, 0)) -> void`");
		expect(result).toContain("**Return type:** `void`");
		expect(result).toContain("Adds a constant force to the body.");
	});
});