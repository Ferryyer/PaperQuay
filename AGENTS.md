# AGENTS.md

## Overview

`Ferryyer/PaperQuay` (`keyless-mineru` default branch) is an Electron + React + TypeScript + SQLite (`sql.js` / `sqlite-vec`) local-first AI paper workspace fork adding keyless MinerU lightweight PDF-to-Markdown parsing and PDF first-page cover cards.

## Commands

- **Frontend dev server**: `npm run web:dev`
- **Desktop Electron dev**: `npm run dev`
- **Typecheck & Vite build**: `npm run build`
- **Desktop package build**: `npm run electron:build`
- **Validate Agent Skill**: `npx skills add . --list`

## Key Boundaries

- Keep both keyless MinerU mode (`<= 10 MB`, `<= 20 pages`, coordinate-free Markdown) and token-based MinerU mode (coordinate-aware blocks) working cleanly side by side in `electron/backend/mineruCommands.cjs` and reader components.
- Never commit personal PDFs, local SQLite databases, MinerU tokens, or model API keys.
