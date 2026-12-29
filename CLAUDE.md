# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## Claude Code notes

- Tool names in AGENTS.md (`read_file`, `search_files`, `edit_file`, ...) are MinAgent's own tools for its model, not Claude Code tools.
- GNU `sed -i` under Git Bash silently converts CRLF files to LF; use the Edit tool or restore CRLF afterwards.
- MinAgent needs an interactive TTY and a reachable endpoint, so it cannot be launched from Claude Code; verify with `node --test` and `node --check src/minagent.mjs`.
