/**
 * Godot LSP Connection Manager
 *
 * Provides a low-level JSON-RPC 2.0 connection to Godot's built-in LSP server
 * over TCP. Handles message framing, request/response correlation, and the
 * initial handshake sequence.
 *
 * Higher-level helpers like lookupClassAPI() use completion/hover requests
 * against temporary GDScript files to extract structured API information.
 *
 * Godot listens on TCP port 6005 by default (6008 is a common alternate, noted
 * for future fallback support).
 *
 * Usage:
 *   const lsp = new LspManager(godotProjectPath);
 *   await lsp.connect();
 *   const api = await lsp.lookupClassAPI("RigidBody2D");
 *   await lsp.disconnect();
 */

import { createConnection, Socket as NetSocket, type Socket } from "node:net";
import { writeFile, unlink, mkdir, appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "fs";
import { homedir } from "os";
// ── Constants ────────────────────────────────────────────────────────────────

const LSP_HOST = "127.0.0.1";
const LSP_PORT = 6005;
/** Path for the LSP request/response log file */
// 1. Resolve the absolute path to ~/.pi/logs
const logDir = resolve(homedir(), ".pi", "logs");

// 2. Create the directory if it doesn't exist (recursive: true handles nested folders)
mkdirSync(logDir, { recursive: true });

// 3. Define your final log file path
const LOG_FILE = resolve(logDir, "godot-lsp.log");
/** Alternate port Godot may listen on (not used yet, noted for future fallback) */
const LSP_PORT_ALTERNATE = 6008;
const CONNECT_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 10_000;
const GODOT_LAUNCH_TIMEOUT_MS = 30_000;

// ── Types ────────────────────────────────────────────────────────────────────

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (reason: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

/** Category of a completion item returned by the Godot LSP */
export enum SymbolKind {
	METHOD = "method",
	PROPERTY = "property",
	SIGNAL = "signal",
	CLASS = "class",
	ENUM = "enum",
	CONSTANT = "constant",
	OTHER = "other",
}

export interface SymbolInfo {
	label: string;
	kind: SymbolKind;
	detail: string;
	documentation: string;
}

export interface ClassAPI {
	className: string;
	inheritance: string[];
	methods: SymbolInfo[];
	properties: SymbolInfo[];
	signals: SymbolInfo[];
	enums: SymbolInfo[];
	constants: SymbolInfo[];
	classDescription: string;
}

export interface MethodSignature {
	className: string;
	methodName: string;
	signature: string;
	returnType: string;
	documentation: string;
}

export interface SearchResult {
	name: string;
	kind: SymbolKind;
	containerName: string;
	detail: string;
}

export interface DefinitionLocation {
	/** Absolute path to the file containing the definition */
	uri: string;
	/** 0-based line number */
	line: number;
	/** 0-based character offset */
	character: number;
}

// ── JSON-RPC Protocol ────────────────────────────────────────────────────────

/**
 * Encode a JSON-RPC message with Content-Length framing (standard LSP format).
 */
function encodeMessage(msg: object): Buffer {
	const body = JSON.stringify(msg);
	const header = `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n`;
	return Buffer.concat([Buffer.from(header, "utf8"), Buffer.from(body, "utf8")]);
}

/**
 * Parse a single LSP message from a buffer.
 * Returns the message object and the remaining unconsumed bytes, or null if
 * the buffer contains an incomplete message.
 */
function tryParseMessage(buffer: Buffer): { message: object; rest: Buffer } | null {
	const headerEnd = buffer.indexOf("\r\n\r\n");
	if (headerEnd === -1) return null;

	const headerStr = buffer.subarray(0, headerEnd).toString("utf8");
	const contentLengthMatch = headerStr.match(/Content-Length:\s*(\d+)/i);
	if (!contentLengthMatch) return null;

	const contentLength = parseInt(contentLengthMatch[1], 10);
	const bodyStart = headerEnd + 4; // skip \r\n\r\n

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

// ── CompletionItemKind → SymbolKind mapping ──────────────────────────────────

/**
 * Map LSP CompletionItemKind to our domain SymbolKind.
 *
 * LSP-defined kinds:
 *   1=Text, 2=Method, 3=Function, 4=Constructor, 5=Field, 6=Variable,
 *   7=Class, 8=Interface, 9=Module, 10=Property, 11=Unit, 12=Value,
 *   13=Enum, 14=Keyword, 15=Snippet, 16=Color, 17=File, 18=Reference,
 *   19=Folder, 20=EnumMember, 21=Constant, 22=Struct, 23=Event,
 *   24=Operator, 25=TypeParameter
 */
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

/**
 * Map LSP SymbolKind (from workspace/symbol) to our SymbolKind.
 * LSP SymbolKind: 1=File,2=Module,3=Namespace,4=Package,5=Class,
 * 6=Method,7=Property,8=Field,9=Constructor,10=Enum,11=Interface,
 * 12=Function,13=Variable,14=Constant,15=String,16=Number,17=Boolean,
 * 18=Array, 19=Object,20=Key,21=Null,22=EnumMember,23=Struct,24=Event,
 * 25=Operator,26=TypeParameter
 */
function lspSymbolKindToSymbolKind(kind: number): SymbolKind {
	switch (kind) {
		case 6: case 9: case 12: case 25:
			return SymbolKind.METHOD;
		case 7: case 8: case 13: case 23:
			return SymbolKind.PROPERTY;
		case 5:
			return SymbolKind.CLASS;
		case 10: case 22:
			return SymbolKind.ENUM;
		case 14:
			return SymbolKind.CONSTANT;
		case 24:
			return SymbolKind.SIGNAL;
		default:
			return SymbolKind.OTHER;
	}
}

// ── LSP Connection Manager ───────────────────────────────────────────────────

export class LspManager {
	private socket: Socket | null = null;
	private buffer = Buffer.alloc(0);
	private nextId = 1;
	private pending = new Map<number, PendingRequest>();
	private isInitialized = false;
	private godotProcess: ReturnType<typeof import("node:child_process").spawn> | null = null;
	private godotPath: string;
	private projectPath: string;
	private tempFileCounter = 0;

	constructor(godotPath: string, projectPath: string) {
		this.godotPath = godotPath;
		this.projectPath = projectPath;
		this.setupLogging();
	}

	// ── Logging ──────────────────────────────────────────────────────────────────

	/**
	 * Ensure the log directory exists and open a write stream to the log file.
	 */
	private async setupLogging(): Promise<void> {
		try {
			await mkdir(resolve(LOG_FILE, ".."), { recursive: true });
		} catch {
			// Best-effort — logging is non-critical
		}
	}

	/**
	 * Append a line to the LSP log file with an ISO timestamp prefix.
	 */
	private async logEntry(entry: string): Promise<void> {
		try {
			const timestamp = new Date().toISOString();
			const data = `[${timestamp}] ${entry}\n`;
			await appendFile(LOG_FILE, data, "utf8");
		} catch {
			// Best-effort — logging should never throw
		}
	}

	/**
	 * Log a formatted JSON-RPC message (sent or received).
	 */
	private async logMessage(direction: "SEND" | "RECV", msg: Record<string, unknown>): Promise<void> {
		const method = msg.method as string ?? "(response)";
		const id = msg.id ?? "-";
		const summary = msg.method
			? `${direction}  [${id}] ${method}`
			: `${direction}  [${id}] response`;

		// Omit the full params for large bodies (e.g. didOpen text) to keep log readable
		const logged: Record<string, unknown> = { ...msg };
		if (logged.params && typeof logged.params === "object") {
			const params = logged.params as Record<string, unknown>;
			if (params.textDocument && params.textDocument?.text) {
				params.textDocument = { ...params.textDocument as Record<string, unknown>, text: `<${String((params.textDocument as Record<string, unknown>).text).length} chars>` };
			}
		}

		await this.logEntry(`${summary}\n${JSON.stringify(logged, null, 2)}`);
	}

	// ── Connection Management ──────────────────────────────────────────────────

	/**
	 * Establish a TCP connection to the Godot LSP server.
	 * If Godot is not already listening, launches it in headless editor mode.
	 * Performs the LSP handshake (initialize → initialized → workspace folders).
	 */
	async connect(signal?: AbortSignal): Promise<void> {
		if (this.socket && this.isInitialized) return;

		// Close any stale connection first
		await this.disconnect();

		// Check if LSP is already running
		const portOpen = await this.isPortOpen(LSP_PORT, LSP_HOST, 1000);

		if (!portOpen) {
			await this.launchGodot();
			// Wait for LSP to become available
			const started = await this.waitForPort(LSP_PORT, LSP_HOST, GODOT_LAUNCH_TIMEOUT_MS, signal);
			if (!started) {
				throw new Error(
					`Godot LSP did not start within ${GODOT_LAUNCH_TIMEOUT_MS / 1000}s. ` +
					`Make sure "${this.godotPath}" is valid and the project at "${this.projectPath}" has a project.godot file.`,
				);
			}
		}

		await this.connectSocket(signal);
		await this.performHandshake(signal);
	}

	/**
	 * Disconnect from the LSP server and kill the Godot process.
	 */
	async disconnect(): Promise<void> {
		this.logEntry("Disconnecting from Godot LSP");

		// Reject all pending requests
		for (const [id, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(new Error("LSP connection closed"));
			this.pending.delete(id);
		}

		if (this.socket) {
			this.socket.end();
			this.socket.destroy();
			this.socket = null;
		}

		this.buffer = Buffer.alloc(0);
		this.isInitialized = false;

		if (this.godotProcess) {
			try {
				this.godotProcess.kill("SIGTERM");
			} catch {
				// Process may already be dead
			}
			this.godotProcess = null;
		}

		this.logEntry("Disconnected from Godot LSP");
	}

	// ── High-Level API Lookups ─────────────────────────────────────────────────

	/**
	 * Look up the full API surface of a Godot class.
	 *
	 * Creates a temporary GDScript file that extends the class, opens it in the
	 * LSP, requests completion at a cursor position inside a method body, then
	 * categorizes the results into methods, properties, signals, enums, and
	 * constants.
	 */
	async lookupClassAPI(className: string, signal?: AbortSignal): Promise<ClassAPI> {
		await this.connect(signal);

		const tempDir = join(tmpdir(), "pi-godot-lsp-cache");
		await mkdir(tempDir, { recursive: true });

		const tempFile = join(tempDir, `_api_lookup_${this.tempFileCounter++}_${randomUUID().slice(0, 8)}.gd`);
		const content = `extends ${className}\n\nfunc _ready():\n\t`;

		await writeFile(tempFile, content, "utf8");

		const fileUri = `file://${tempFile}`;

		try {
			// Open the temp file in the LSP
			await this.request(
				"textDocument/didOpen",
				{
					textDocument: {
						uri: fileUri,
						languageId: "gdscript",
						version: 1,
						text: content,
					},
				},
				signal,
				true, // notification
			);

			// Request completion at the cursor position (line 2, character 1 = the tab)
			const completionResult = await this.request(
				"textDocument/completion",
				{
					textDocument: { uri: fileUri },
					position: { line: 2, character: 1 },
					context: { triggerKind: 1 }, // Invoked
				},
				signal,
			);

			// Also get hover info on the class name for class-level documentation
			let classDescription = "";
			try {
				const hoverResult = await this.request(
					"textDocument/hover",
					{
						textDocument: { uri: fileUri },
						position: { line: 0, character: 8 }, // just past "extends "
					},
					signal,
				);
				classDescription = this.extractHoverText(hoverResult);
			} catch {
				// Hover is optional — proceed without class docs
			}

			// Attempt to get inheritance chain from hover on the extends line
			const inheritance = await this.resolveInheritanceChain(className, signal);

			// Parse the completion list into our structured format
			return this.parseCompletionResult(className, inheritance, completionResult, classDescription);
		} finally {
			// Clean up temp file
			try {
				await this.request(
					"textDocument/didClose",
					{ textDocument: { uri: fileUri } },
					signal,
					true, // notification
				);
			} catch {
				// Best-effort close
			}
			try {
				await unlink(tempFile);
			} catch {
				// Best-effort cleanup
			}
		}
	}

	/**
	 * Look up the signature and documentation for a specific method on a class.
	 */
	async lookupMethodSignature(className: string, methodName: string, signal?: AbortSignal): Promise<MethodSignature | null> {
		await this.connect(signal);

		const tempDir = join(tmpdir(), "pi-godot-lsp-cache");
		await mkdir(tempDir, { recursive: true });

		const tempFile = join(tempDir, `_method_lookup_${this.tempFileCounter++}_${randomUUID().slice(0, 8)}.gd`);
		const content = `extends Node\n\nfunc _ready():\n\t${className}.new().${methodName}()`;

		await writeFile(tempFile, content, "utf8");

		const fileUri = `file://${tempFile}`;

		try {
			// Open the temp file
			await this.request(
				"textDocument/didOpen",
				{
					textDocument: {
						uri: fileUri,
						languageId: "gdscript",
						version: 1,
						text: content,
					},
				},
				signal,
				true,
			);

			// Request hover at the method name position
			// The method name starts after `${className}.new().`
			const methodStart = `\t${className}.new().`.length;
			// Find the method name column (it's at position after the `.`)
			const hoverPos = { line: 2, character: methodStart };

			const hoverResult = await this.request(
				"textDocument/hover",
				{
					textDocument: { uri: fileUri },
					position: hoverPos,
				},
				signal,
			);

			if (!hoverResult) return null;

			const docText = this.extractHoverText(hoverResult);
			if (!docText) return null;

			return {
				className,
				methodName,
				signature: this.extractSignature(docText, methodName),
				returnType: this.extractReturnType(docText),
				documentation: docText,
			};
		} finally {
			try {
				await this.request(
					"textDocument/didClose",
					{ textDocument: { uri: fileUri } },
					signal,
					true,
				);
			} catch { /* ignore */ }
			try {
				await unlink(tempFile);
			} catch { /* ignore */ }
		}
	}

	/**
	 * Find the definition location of a symbol at a given position in a file.
	 *
	 * Opens the file in the LSP, sends textDocument/definition, and returns
	 * the location (uri, line, character) where the symbol is defined.
	 * Returns null if no definition is found.
	 */
	async findDefinition(
		filePath: string,
		line: number,
		character: number,
		signal?: AbortSignal,
	): Promise<DefinitionLocation | null> {
		await this.connect(signal);

		const resolvedPath = resolve(filePath);
		const fileUri = `file://${resolvedPath}`;

		// Read the file content so we can open it in the LSP
		const { readFile } = await import("node:fs/promises");
		let content: string;
		try {
			content = await readFile(resolvedPath, "utf8");
		} catch {
			throw new Error(`Cannot read file for definition lookup: ${resolvedPath}`);
		}

		// Open the file in the LSP
		await this.request(
			"textDocument/didOpen",
			{
				textDocument: {
					uri: fileUri,
					languageId: "gdscript",
					version: 1,
					text: content,
				},
			},
			signal,
			true, // notification
		);

		try {
			const result = await this.request(
				"textDocument/definition",
				{
					textDocument: { uri: fileUri },
					position: { line, character },
				},
				signal,
			);

			if (!result) return null;

			// Result can be a single Location or Location[]
			const locations = Array.isArray(result) ? result : [result];
			if (locations.length === 0) return null;

			// Return the first (most relevant) definition
			const loc = locations[0] as Record<string, unknown>;
			const locUri = String(loc.uri ?? "");
			const range = loc.range as Record<string, unknown> | undefined;
			const start = range?.start as Record<string, unknown> | undefined;

			if (!locUri || !start) return null;

			return {
				uri: locUri,
				line: Number(start.line ?? 0),
				character: Number(start.character ?? 0),
			};
		} finally {
			// Close the file we opened
			try {
				await this.request(
					"textDocument/didClose",
					{ textDocument: { uri: fileUri } },
					signal,
					true,
				);
			} catch {
				// Best-effort close
			}
		}
	}

	/**
	 * Search for symbols across the Godot workspace using workspace/symbol.
	 */
	async searchSymbols(query: string, signal?: AbortSignal): Promise<SearchResult[]> {
		await this.connect(signal);

		const result = await this.request(
			"workspace/symbol",
			{ query },
			signal,
		);

		if (!Array.isArray(result)) return [];

		return result.map((item: any) => ({
			name: item.name ?? "",
			kind: lspSymbolKindToSymbolKind(item.kind ?? 1),
			containerName: item.containerName ?? "",
			detail: item.detail ?? "",
		}));
	}

	// ── Low-Level JSON-RPC ─────────────────────────────────────────────────────

	/**
	 * Send a JSON-RPC request and wait for the response.
	 * If `isNotification` is true, no response is expected.
	 */
	async request(
		method: string,
		params: unknown,
		signal?: AbortSignal,
		isNotification = false,
	): Promise<unknown> {
		if (!this.socket) {
			throw new Error("Not connected to Godot LSP. Call connect() first.");
		}

		const id = this.nextId++;

		const msg: Record<string, unknown> = {
			jsonrpc: "2.0",
			method,
		};
		if (!isNotification) {
			msg.id = id;
		}
		if (params !== undefined) {
			msg.params = params;
		}

		if (isNotification) {
			this.logMessage("SEND", msg as Record<string, unknown>);
			this.socket.write(encodeMessage(msg));
			return undefined;
		}

		return new Promise<unknown>((resolve, reject) => {
			// Clean up on abort
			const onAbort = () => {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(new DOMException("Request cancelled", "AbortError"));
			};

			if (signal?.aborted) {
				reject(new DOMException("Request cancelled", "AbortError"));
				return;
			}

			signal?.addEventListener("abort", onAbort, { once: true });

			const timer = setTimeout(() => {
				this.pending.delete(id);
				signal?.removeEventListener("abort", onAbort);
				reject(new Error(`LSP request timed out after ${REQUEST_TIMEOUT_MS}ms: ${method}`));
			}, REQUEST_TIMEOUT_MS);

			this.pending.set(id, {
				resolve: (value) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(value);
				},
				reject: (err) => {
					signal?.removeEventListener("abort", onAbort);
					reject(err);
				},
				timer,
			});

			this.logMessage("SEND", msg as Record<string, unknown>);
			this.socket!.write(encodeMessage(msg));
		});
	}

	// ── Private Helpers ────────────────────────────────────────────────────────

	private async connectSocket(signal?: AbortSignal): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const socket = createConnection({ host: LSP_HOST, port: LSP_PORT }, () => {
				clearTimeout(timeout);
				this.socket = socket;
				this.logEntry(`Connected to Godot LSP at ${LSP_HOST}:${LSP_PORT}`);
				resolve();
			});

			const timeout = setTimeout(() => {
				socket.destroy();
				reject(new Error(`TCP connection to ${LSP_HOST}:${LSP_PORT} timed out`));
			}, CONNECT_TIMEOUT_MS);

			if (signal?.aborted) {
				clearTimeout(timeout);
				socket.destroy();
				reject(new DOMException("Connection cancelled", "AbortError"));
				return;
			}

			signal?.addEventListener("abort", () => {
				clearTimeout(timeout);
				socket.destroy();
				reject(new DOMException("Connection cancelled", "AbortError"));
			}, { once: true });

			socket.on("data", (data: Buffer) => {
				this.buffer = Buffer.concat([this.buffer, data]);
				this.processBuffer();
			});

			socket.on("error", (err: Error) => {
				clearTimeout(timeout);
				if (!this.socket) {
					reject(err);
				}
			});

			socket.on("close", () => {
				// Connection lost — reject all pending requests
				for (const [, pending] of this.pending) {
					clearTimeout(pending.timer);
					pending.reject(new Error("LSP connection closed by server"));
				}
				this.pending.clear();
				this.socket = null;
				this.isInitialized = false;
			});
		});
	}

	/**
	 * Process buffered data: extract complete LSP messages and resolve/reject
	 * pending requests. Notifications without an id are silently discarded
	 * (except for unexpected diagnostics which we log).
	 */
	private processBuffer(): void {
		while (this.buffer.length > 0) {
			const parsed = tryParseMessage(this.buffer);
			if (!parsed) break;

			const { message, rest } = parsed;
			this.buffer = rest;

			const msg = message as Record<string, unknown>;
			const msgId = msg.id;
			const method = msg.method as string | undefined;

			// Log every incoming message
			this.logMessage("RECV", msg);

			if (typeof msgId === "number" && this.pending.has(msgId)) {
				const pending = this.pending.get(msgId)!;
				clearTimeout(pending.timer);
				this.pending.delete(msgId);

				if (msg.error) {
					const err = msg.error as { message?: string; code?: number };
					pending.reject(new Error(`LSP error (${err.code ?? "unknown"}): ${err.message ?? "Unknown error"}`));
				} else {
					pending.resolve(msg.result);
				}
			} else if (method === "textDocument/publishDiagnostics") {
				// Godot sends diagnostics when we open temp files — already logged above
			}
			// Other server-initiated notifications (e.g., $/progress) are already logged above
		}
	}

	private async performHandshake(signal?: AbortSignal): Promise<void> {
		// Step 1: Initialize
		const rootUri = `file://${this.projectPath}`;
		const result = await this.request(
			"initialize",
			{
				processId: null,
				capabilities: {
					textDocument: {
						completion: {
							dynamicRegistration: true,
							completionItem: {
								snippetSupport: false,
							},
						},
						hover: {
							dynamicRegistration: true,
						},
						synchronization: {
							dynamicRegistration: true,
							didSave: false,
						},
					},
					workspace: {
						symbol: {
							dynamicRegistration: true,
						},
						workspaceFolders: true,
					},
				},
				rootUri,
				rootPath: this.projectPath,
				workspaceFolders: [
					{
						uri: rootUri,
						name: this.projectPath.split("/").pop() ?? "project",
					},
				],
			},
			signal,
		);

		if (!result) {
			throw new Error("LSP initialize returned no result");
		}

		// Step 2: Send initialized notification
		await this.request("initialized", {}, signal, true);

		// Step 3: Set workspace folders (required for Godot to resolve res:// paths)
		await this.request(
			"workspace/didChangeWorkspaceFolders",
			{
				event: {
					added: [
						{
							uri: rootUri,
							name: this.projectPath.split("/").pop() ?? "project",
						},
					],
					removed: [],
				},
			},
			signal,
			true,
		);

		this.isInitialized = true;
	}

	/**
	 * Launch Godot editor in headless mode. The process is detached so it
	 * outlives the pi process if needed.
	 */
	private async launchGodot(): Promise<void> {
		const { spawn } = await import("node:child_process");

		return new Promise<void>((resolve, reject) => {
			const args = [
				"--editor",
				"--headless",
				"--display-driver", "headless",
				"--audio-driver", "Dummy",
				"--lsp-port", String(LSP_PORT),
				"--path", this.projectPath,
			];

			const proc = spawn(this.godotPath, args, {
				detached: true,
				stdio: "ignore",
				windowsHide: true,
			});

			proc.unref();

			proc.on("error", (err: Error) => {
				reject(new Error(`Failed to launch Godot: ${err.message}`));
			});

			// Give it a moment to start — actual LSP availability is checked
			// by waitForPort afterwards
			setTimeout(() => {
				this.godotProcess = proc;
				resolve();
			}, 500);
		});
	}

	/**
	 * Check if a TCP port is open.
	 */
	private isPortOpen(port: number, host: string, timeoutMs: number): Promise<boolean> {
		return new Promise((resolve) => {
			const socket = new NetSocket();
			socket.setTimeout(timeoutMs);

			socket.on("connect", () => {
				socket.destroy();
				resolve(true);
			});

			socket.on("error", () => {
				socket.destroy();
				resolve(false);
			});

			socket.on("timeout", () => {
				socket.destroy();
				resolve(false);
			});

			socket.connect(port, host);
		});
	}

	/**
	 * Poll a TCP port until it's open or timeout expires.
	 */
	private async waitForPort(
		port: number,
		host: string,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<boolean> {
		const start = Date.now();
		while (Date.now() - start < timeoutMs) {
			if (signal?.aborted) return false;

			const open = await this.isPortOpen(port, host, 500);
			if (open) return true;

			await new Promise((r) => setTimeout(r, 500));
		}
		return false;
	}

	/**
	 * Extract text from an LSP hover result.
	 * Hover contents can be a string, MarkupContent, or MarkedString.
	 */
	private extractHoverText(result: unknown): string {
		if (!result) return "";
		const r = result as Record<string, unknown>;
		const contents = r.contents;

		if (typeof contents === "string") return contents;

		if (contents && typeof contents === "object") {
			const c = contents as Record<string, unknown>;
			if (c.kind === "markdown" || c.kind === "plaintext") {
				return String(c.value ?? "");
			}
		}

		if (Array.isArray(contents)) {
			return contents.map((item: unknown) => {
				if (typeof item === "string") return item;
				if (item && typeof item === "object") {
					const i = item as Record<string, unknown>;
					return String(i.value ?? "");
				}
				return "";
			}).join("\n");
		}

		return "";
	}

	/**
	 * Parse a textDocument/completion result into our structured ClassAPI format.
	 */
	private parseCompletionResult(
		className: string,
		inheritance: string[],
		completionResult: unknown,
		classDescription: string,
	): ClassAPI {
		const methods: SymbolInfo[] = [];
		const properties: SymbolInfo[] = [];
		const signals: SymbolInfo[] = [];
		const enums: SymbolInfo[] = [];
		const constants: SymbolInfo[] = [];

		if (!completionResult) {
			return { className, inheritance, methods, properties, signals, enums, constants, classDescription };
		}

		const items = this.extractCompletionItems(completionResult);

		for (const item of items) {
			const label = typeof item.label === "string" ? item.label : "";
			const kind = completionKindToSymbolKind(item.kind ?? 1);
			const detail = typeof item.detail === "string" ? item.detail : "";
			const documentation = this.extractCompletionDoc(item);

			const info: SymbolInfo = { label, kind, detail, documentation };

			switch (kind) {
				case SymbolKind.METHOD:
					methods.push(info);
					break;
				case SymbolKind.PROPERTY:
					properties.push(info);
					break;
				case SymbolKind.SIGNAL:
					signals.push(info);
					break;
				case SymbolKind.ENUM:
					enums.push(info);
					break;
				case SymbolKind.CONSTANT:
					constants.push(info);
					break;
				default:
					// Group other items by label heuristics
					if (label.startsWith("signal_") || label.endsWith("_signal")) {
						signals.push(info);
					} else if (label === label.toUpperCase() && !label.includes("(")) {
						constants.push(info);
					} else {
						properties.push(info);
					}
					break;
			}
		}

		return {
			className,
			inheritance,
			methods,
			properties,
			signals,
			enums,
			constants,
			classDescription,
		};
	}

	/**
	 * Extract the items array from a completion result.
	 * The result may be a CompletionList ({ isIncomplete, items }) or a raw array.
	 */
	private extractCompletionItems(result: unknown): any[] {
		if (Array.isArray(result)) return result;
		if (result && typeof result === "object") {
			const r = result as Record<string, unknown>;
			if (Array.isArray(r.items)) return r.items;
		}
		return [];
	}

	/**
	 * Extract documentation text from a completion item.
	 * Documentation can be a string or MarkupContent.
	 */
	private extractCompletionDoc(item: any): string {
		const doc = item.documentation;
		if (!doc) return "";
		if (typeof doc === "string") return doc;
		if (doc && typeof doc === "object") {
			const d = doc as Record<string, unknown>;
			return String(d.value ?? "");
		}
		return "";
	}

	/**
	 * Resolve the inheritance chain for a class by repeatedly querying hover
	 * on `extends ParentClass` until we hit a built-in root (like Object).
	 */
	private async resolveInheritanceChain(
		className: string,
		signal?: AbortSignal,
	): Promise<string[]> {
		const chain: string[] = [className];
		let current = className;
		const maxDepth = 10;

		for (let i = 0; i < maxDepth; i++) {
			try {
				const parent = await this.getClassParent(current, signal);
				if (!parent || parent === current || parent === "null") break;
				chain.push(parent);
				current = parent;
				if (parent === "Object" || parent === "RefCounted") break;
			} catch {
				break;
			}
		}

		return chain;
	}

	/**
	 * Determine the parent class of a given class by inspecting hover text
	 * from a temporary `extends ClassName` file.
	 */
	private async getClassParent(className: string, signal?: AbortSignal): Promise<string | null> {
		const tempDir = join(tmpdir(), "pi-godot-lsp-cache");
		await mkdir(tempDir, { recursive: true });

		const tempFile = join(tempDir, `_parent_lookup_${randomUUID().slice(0, 8)}.gd`);
		const content = `extends ${className}`;
		await writeFile(tempFile, content, "utf8");

		const fileUri = `file://${tempFile}`;

		try {
			await this.request("textDocument/didOpen", {
				textDocument: { uri: fileUri, languageId: "gdscript", version: 1, text: content },
			}, signal, true);

			const hoverResult = await this.request("textDocument/hover", {
				textDocument: { uri: fileUri },
				position: { line: 0, character: 8 },
			}, signal);

			const docText = this.extractHoverText(hoverResult);
			// Parse "Extends: ParentClass" from hover text
			const extendsMatch = docText.match(/Extends:\s*(\w+)/i);
			return extendsMatch ? extendsMatch[1] : null;
		} finally {
			try {
				await this.request("textDocument/didClose", { textDocument: { uri: fileUri } }, signal, true);
			} catch { /* ignore */ }
			try { await unlink(tempFile); } catch { /* ignore */ }
		}
	}

	/**
	 * Extract a method signature (first line) from hover documentation text.
	 */
	private extractSignature(docText: string, methodName: string): string {
		const lines = docText.split("\n");
		for (const line of lines) {
			if (line.includes(methodName) && (line.includes("(") || line.includes("->"))) {
				return line.trim();
			}
		}
		return methodName;
	}

	/**
	 * Extract return type from hover documentation.
	 */
	private extractReturnType(docText: string): string {
		const arrowMatch = docText.match(/->\s*(\w+(?:<[^>]+>)?)/);
		return arrowMatch ? arrowMatch[1] : "void";
	}
}
