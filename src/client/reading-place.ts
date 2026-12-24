/**
 * Remembers which lines are on screen before a list changes. The returned function scrolls the
 * first one that survived back to where it was, even when lines were added or removed above it.
 */
export function keepReadingPlace(scroller: HTMLElement): () => void {
  const top = scroller.getBoundingClientRect().top;

  const places = readingLines(scroller)
    .map((line) => ({ key: line.dataset.readingKey, ...edges(line) }))
    .filter(({ bottom }) => bottom > top);

  // At the very top there is no place to lose; new lines should be visible right away.
  const atStart = scroller.scrollTop === 0;

  return () => {
    if (atStart) {
      return;
    }

    const lines = new Map(readingLines(scroller).map((line) => [line.dataset.readingKey, line]));

    for (const place of places) {
      const line = lines.get(place.key);

      if (line) {
        scroller.scrollTop += edges(line).top - place.top;

        return;
      }
    }
  };
}

function readingLines(scroller: HTMLElement) {
  return [...scroller.querySelectorAll<HTMLElement>("[data-reading-key]")];
}

function edges(line: HTMLElement) {
  const { top, bottom } = line.getBoundingClientRect();

  return { top, bottom };
}
