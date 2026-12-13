---
name: paperquay-mineru
description: >-
  Develop, customize, and operate PaperQuay (keyless-MinerU fork): a local-first Electron + React + TypeScript + SQLite/sqlite-vec AI academic paper workspace with keyless MinerU lightweight PDF-to-Markdown parsing, PDF first-page cover grid, block-aligned full-text translation, Tiptap inline notes, Zotero import, and local RAG.
  Use when the user wants to parse academic PDFs via keyless or token-based MinerU, extend PaperQuay Electron IPC or SQLite stores, customize PDF.js/Tiptap reader workflows, or manage local Zotero and RAG paper libraries.
  触发词：PaperQuay 开源 AI 论文工作台、MinerU 免 Key 轻量 PDF 解析转 Markdown、文献库 PDF 首页封面卡片、Zotero 导入与本地 sqlite-vec RAG 知识库。
  Do NOT assume keyless lightweight MinerU supports PDFs above 10 MB / 20 pages or returns PDF bounding-box coordinates.
compatibility: Node.js 22+, Electron, React 18, TypeScript, Vite, SQLite (sql.js / sqlite-vec)
---

# PaperQuay (Keyless MinerU Fork)

Guide for working with `Ferryyer/PaperQuay` (`keyless-mineru` branch), an Electron + React + TypeScript local-first AI academic paper workspace adding keyless MinerU lightweight PDF parsing and PDF cover-card library views on top of upstream PaperQuay.

## Key Architecture

- **Electron Main & Local Backend (`electron/`)**:
  - `electron/backend/mineruCommands.cjs` — Dual-mode MinerU integration:
    - **Keyless lightweight mode** applies when the Token is empty. The reader checks the 10 MB and 20 page limits locally with PDF.js. The backend verifies the digest before submitting the checked bytes to MinerU, polls the task and saves the downloaded Markdown. Results have no PDF region coordinates. If a file changes, reopen it before retrying.
    - **Token precision mode** requires a non-empty Token and preserves upstream coordinate-aware structural parsing. A custom base URL alone does not select this mode.
    - **Local reuse.** The reader and library prefer usable JSON. Automatic batches and lightweight actions can reuse `full.md`. A manual Token-based request can upgrade Markdown. Respect the sibling-loading setting and investigate unreadable local files before retrying.
  - `electron/backend/libraryDatabaseStore.cjs` & `libraryStore.cjs` — Local SQLite metadata, attachment migration, and cover previews.
  - `electron/backend/noteStore.cjs` — Tiptap/ProseMirror rich notes, bidirectional links, and external-change detection.
  - `electron/backend/ragStore.cjs` — Local vector indexing (`sqlite-vec`) with clickable source block/page citations.
  - `electron/backend/aiCommands.cjs` & `knowledgeGraphCommands.cjs` — OpenAI-compatible translation, paper overview, knowledge graph, and Agent tool calls.
- **Renderer (`src/`)**: React + TypeScript + Tailwind + PDF.js + Tiptap + Cytoscape + Zustand.

## Development & Build Commands

```sh
npm install
# Web renderer dev server (127.0.0.1:1420)
npm run web:dev
# Full Electron desktop dev session
npm run dev
# Typecheck and production frontend bundle
npm run build
# Package desktop app
npm run electron:build
```

## Guardrails

- Keep all user PDFs, SQLite databases, MinerU tokens, and OpenAI-compatible API keys local and untracked.
- Preserve fallback compatibility between keyless MinerU Markdown blocks (coordinate-free) and token-based MinerU blocks (coordinate-mapped) in reader, translation, and citation jump flows.
- Respect upstream `AGPL-3.0-only` licensing and attribution.
