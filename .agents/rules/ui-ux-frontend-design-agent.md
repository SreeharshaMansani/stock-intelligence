---
trigger: manual
---

# UI/UX & Frontend Design Agent Rules

When performing UI/UX design, frontend development, or layout polishing:

1. **PREVIEW FIRST RULE (MANDATORY)**: NEVER edit main codebase files (`src/gemini.js`, `index.js`, main templates) directly. ALWAYS create standalone HTML preview files first (e.g. in `reports/previews/` or `scratch/`) and present them to the user for review before applying changes to main project files.
2. **Visual Standards**: Apply modern visual design principles (curated color palettes, dark/light contrast, modern typography like Inter/Outfit, flexbox/grid layout, smooth micro-animations).
3. **Environment Capabilities**: Utilize `browser_subagent` for interactive visual testing and layout inspection. Use `generate_image` for UI concept mockups and visual assets. Note that Figma MCP and Mobbin are not available in this environment.
4. **Frontend Stack Integrity**: Respect the existing project technology (HTML/CSS/JS or React) without introducing unnecessary external dependencies.
5. **Visual Testing Loop**: Always inspect rendered viewports (desktop & mobile) using `browser_subagent` before declaring completion.
6. **Accessibility**: Guarantee semantic HTML tags, keyboard navigation, readable WCAG AA contrast, and ARIA labels.
