# Godot LSP Tools for pi

Note - this is largely experimental and does not work well at this point

Exposes Godot 4.7's built-in LSP server capabilities as pi tools the LLM can call
during GDScript code generation. Eliminates hallucinated API usage by returning
real data from the running engine.

## LSP Connection

The `LspManager` (`lsp.ts`) connects to Godot's LSP over TCP (port 6005),
auto-launches Godot in headless editor mode if needed, and handles the full
JSON-RPC 2.0 lifecycle: message framing, handshake, request/response correlation.

## Tools

| tool_name | Status | LSP call | example LSP call | Description |
|---|---|---|---|---|
| `godot_api_lookup` (kind=class) | **Implemented** | `textDocument/completion` + `textDocument/hover` | Open temp `extends RigidBody2D`, request completion at cursor | Full API surface of a class: all methods, properties, signals, enums, constants with signatures and docs |
| `godot_api_lookup` (kind=method) | **Implemented** | `textDocument/hover` | Open temp file calling `RigidBody2D.add_force()`, hover on method name | Exact signature, return type, and documentation for one method |
| `godot_api_lookup` (kind=search) | **Implemented** | `workspace/symbol` | `{"query": "collision"}` | Search for symbols across the Godot API by name |
| `godot_validate_file` | **Planned** | `textDocument/didOpen` → capture `textDocument/publishDiagnostics` | Open a `.gd` file, collect all compiler errors/warnings | Returns structured GDScript errors and warnings with line numbers for a file |
| `godot_find_references` | **Planned** | `textDocument/references` | `{"uri": "file:///game.gd", "position": {"line": 5, "character": 10}}` | Find all usages of a symbol across the project |
| `godot_document_symbols` | **Planned** | `textDocument/documentSymbol` | `{"uri": "file:///player.gd"}` | List all functions, signals, variables, and their signatures in a file |
| `godot_find_definition` | **Implemented** | `textDocument/definition` | `{"uri": "file:///game.gd", "position": {"line": 12, "character": 8}}` | Jump to where a symbol is defined (file + line + column) |
| `godot_signature_help` | **Planned** | `textDocument/signatureHelp` | `{"uri": "file:///game.gd", "position": {"line": 8, "character": 25}}` | Get parameter labels and current parameter index for a method call |
| `godot_rename_symbol` | **Planned** | `textDocument/prepareRename` + `textDocument/rename` | Prepare: `{"uri": "file:///game.gd", "position": {"line": 3, "character": 6}}` | Safe project-wide rename of a symbol (validates first, returns edited files) |
| `godot_document_highlights` | **Planned** | `textDocument/documentHighlight` | `{"uri": "file:///game.gd", "position": {"line": 5, "character": 10}}` | Highlight all occurrences of a symbol in the same file |
| `godot_document_links` | **Planned** | `textDocument/documentLink` | `{"uri": "file:///game.gd"}` | Find `res://` and other document links in a GDScript file |

## Current LSP Capabilities (Godot 4.7.0)

From `godot-4-7-0-lsp-capabilities.json`:

| Capability | Supported | Exposed? |
|---|---|---|
| `completionProvider` (trigger: `.` `$` `'` `"`, resolve: true) | ✅ | Via `godot_api_lookup` |
| `declarationProvider` | ✅ | **Planned** (`godot_find_definition`) |
| `definitionProvider` | ✅ | **Planned** (`godot_find_definition`) |
| `documentHighlightProvider` | ✅ | **Planned** |
| `documentLinkProvider` | ✅ | **Planned** |
| `documentSymbolProvider` | ✅ | **Planned** |
| `hoverProvider` | ✅ | Via `godot_api_lookup` |
| `referencesProvider` | ✅ | **Planned** |
| `renameProvider` (prepare: true) | ✅ | **Planned** |
| `signatureHelpProvider` (trigger: `,` `(`) | ✅ | **Planned** |
| `textDocumentSync` (openClose, change=1, save with text) | ✅ | Used internally |
| `workspaceSymbolProvider` | ❌ (false) | Godot still responds — used via `godot_api_lookup` |
| `codeActionProvider` | ❌ | — |
| `documentFormattingProvider` | ❌ | — |
| `foldingRangeProvider` | ❌ | — |
| `implementationProvider` | ❌ | — |
| `typeDefinitionProvider` | ❌ | — |

## Architecture

```
pi LLM
  │
  ├─► godot_api_lookup (tool)
  │     └─► lsp-tool.ts  ──►  lsp.ts (LspManager)
  │                              │
  │                              ├─► TCP socket to Godot Editor (port 6005)
  │                              ├─► JSON-RPC 2.0 framing
  │                              ├─► Auto-launches Godot --headless --editor
  │                              └─► Temp file strategy for class/method lookups
  │
  └─► (planned tools) ──────────► lsp.ts (new methods)
                                    │
                                    ├─► validateFile()  ← capture publishDiagnostics
                                    ├─► findReferences()
                                    ├─► getDocumentSymbols()
                                    ├─► findDefinition()
                                    ├─► getSignatureHelp()
                                    └─► renameSymbol()
```

## File Layout

```
lsp/
├── README.md                        ← this file
├── index.ts                         ← re-exports LspManager, registerApiLookupTool, types
├── lsp.ts                           ← LspManager class (TCP, JSON-RPC, handshake, lookups)
├── lsp-tool.ts                      ← registerApiLookupTool() — pi tool registration
├── godot-4-7-0-lsp-capabilities.json ← raw capabilities response from Godot LSP
└── __tests__/
    └── lsp.test.ts                  ← unit tests for framing, mapping, formatting
```