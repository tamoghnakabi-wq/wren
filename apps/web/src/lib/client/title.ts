/**
 * Keeps the tab's title as given until the returned function is called. Next puts the layout's own title ("App · Wren")
 * in a moment after a page opens: ours goes back over it.
 *
 * The browser hands a title back tidied (spaces at the ends gone, several in a row made one), so what it shows is
 * compared with what it made of ours. Compared with ours itself, a title with such a space never matched: each change
 * was followed by another, without end, and the page stood still.
 */
export function keepTitle(title: string): () => void {
  let shown: string | null = null;
  const apply = () => {
    if (document.title === shown) return;
    document.title = title;
    shown = document.title;
  };
  apply();
  const watch = new MutationObserver(apply);
  watch.observe(document.head, { childList: true, subtree: true, characterData: true });
  return () => watch.disconnect();
}
