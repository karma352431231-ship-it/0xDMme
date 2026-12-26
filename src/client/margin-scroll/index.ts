const lineHeight = 16;
const started = new WeakSet<Document>();

/** Only the empty page beside the workspace: any other target is a control,
 * a panel or a dialog that handles its own scrolling. */
function isMargin(root: Document, target: EventTarget | null): boolean {
  return target === root.body || target === root.documentElement;
}

function distance(event: WheelEvent, page: number): number {
  if (event.deltaMode === 1) return event.deltaY * lineHeight;
  return event.deltaMode === 2 ? event.deltaY * page : event.deltaY;
}

/**
 * On large monitors the workspace is centered (shell-layout.css) and each
 * column scrolls by itself, so the wheel would do nothing over the empty
 * margins. This passes it on to the reading column (26/12/2026).
 */
export function startMarginScroll(
  readingColumn: () => HTMLElement | null,
  root: Document = document,
): void {
  if (started.has(root)) return;
  started.add(root);
  root.addEventListener(
    'wheel',
    (event) => {
      // Ctrl + wheel is the browser's zoom.
      if (event.ctrlKey || !isMargin(root, event.target)) return;
      const column = readingColumn();
      column?.scrollBy({
        top: distance(event, column.clientHeight),
        behavior: 'instant',
      });
    },
    { passive: true },
  );
}
