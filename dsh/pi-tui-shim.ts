/**
 * Minimal pure-JS shim for `@earendil-works/pi-tui` used ONLY when bundling
 * `dist/dsh/index.js`, so shared `clients/` modules that statically import
 * `pi-tui` for Pi's TUI widget can be bundled without requiring `pi-tui` at
 * runtime under `dsh`.
 */
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

export function visibleWidth(text: string): number {
	return [...text.replace(ANSI_ESCAPE, "")].length;
}

export function truncateToWidth(
	text: string,
	maxWidth: number,
	ellipsis = "…",
): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(text) <= maxWidth) return text;
	const chars = [...text];
	const keep = Math.max(0, maxWidth - ellipsis.length);
	return chars.slice(0, keep).join("") + ellipsis;
}

export class Text {
	private readonly content: string;
	constructor(content = "") {
		this.content = content;
	}
	render(): string[] {
		return this.content.split("\n");
	}
}
