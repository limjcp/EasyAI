/** Small DOM helpers shared by the screens (no framework, no build magic). */

export function element<T extends Element>(
  root: ParentNode,
  selector: string,
): T {
  const node = root.querySelector<T>(selector);
  if (node === null) {
    throw new Error(`EasyAI Worker UI is missing ${selector}`);
  }
  return node;
}

export function elements<T extends Element>(
  root: ParentNode,
  selector: string,
): T[] {
  return Array.from(root.querySelectorAll<T>(selector));
}

export function setHidden(node: Element, hidden: boolean): void {
  if (node instanceof HTMLElement) {
    node.hidden = hidden;
  }
}

/** Human-readable duration for the status screen. */
export function formatUptime(uptimeMs: number): string {
  if (!Number.isFinite(uptimeMs) || uptimeMs <= 0) {
    return '—';
  }
  const totalSeconds = Math.floor(uptimeMs / 1000);
  if (totalSeconds < 60) {
    return `${String(totalSeconds)} s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    return `${String(totalMinutes)} min`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) {
    return minutes === 0
      ? `${String(hours)} h`
      : `${String(hours)} h ${String(minutes)} min`;
  }
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest === 0
    ? `${String(days)} d`
    : `${String(days)} d ${String(rest)} h`;
}
