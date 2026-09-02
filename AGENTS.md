# Workspace Agent Directives

## 1. "Explain First" Rule
- When the user asks to **"explain first"** (or says "explain before doing", "explain first", etc.):
  - Provide a clear, minimal explanation of the root cause and proposed solution.
  - **Do NOT edit or modify files**.
  - **Do NOT execute modifying commands or triggering API calls directly**.
  - Wait for the user's explicit confirmation or instructions before proceeding to modify code.

## 2. General Principles
- Prioritize simple, surgical code corrections over structural rewrites.
- Keep explanations direct and minimal without conversational filler.
- Output clean, working code snippets when approved.
