/**
 * LSP Module — re-exports
 *
 * Entry point for the godot LSP integration. Provides:
 * - LspManager: TCP/JSON-RPC connection to Godot's built-in LSP
 * - registerApiLookupTool: Pi tool registration for godot_api_lookup
 * - SymbolKind, ClassAPI, SymbolInfo, etc.: Types for API results
 */

export { LspManager, SymbolKind } from "./lsp";
export type { ClassAPI, SymbolInfo, MethodSignature, SearchResult } from "./lsp";
export { registerApiLookupTool } from "./lsp-tool";
export { registerFindDefinitionTool } from "./find-definition-tool";
