/** The web page a note is about, named by its site so you can see where it goes. */
export function NoteLink({ url }: { url: string | null }) {
  if (!url) return null;
  const site = new URL(url).hostname.replace(/^www\./, "");
  return (
    <a
      className="link-btn"
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      style={{ marginTop: 8, fontSize: 12.5, whiteSpace: "normal", overflowWrap: "anywhere" }}
    >
      Open on {site} ↗
    </a>
  );
}
