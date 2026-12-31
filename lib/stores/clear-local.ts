// What the browser may still keep of someone's account beyond the session cookie:
// pictures and proposals from chats, saved when the app had its own chat. Nothing
// writes these any more, but signing out on a shared computer should leave none of
// it. Display settings (theme, panel sizes) stay.
const PERSONAL_KEYS = [
  "macrotide_chat_images_v1",
  "macrotide_chat_cards_v1",
  "macrotide_chat_active_thread",
  "macrotide_chat_active_at",
];

export function clearPersonalLocalData(): void {
  for (const key of PERSONAL_KEYS) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // Storage unavailable (private mode): nothing was kept there either.
    }
  }
}
