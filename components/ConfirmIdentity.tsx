"use client";

import { useCallback, useState } from "react";
import { Modal } from "@/components/Modal";
import { ProviderIcon } from "@/components/ProviderIcon";
import { authClient } from "@/lib/auth/client";
import { startConfirming } from "@/lib/auth/confirming";

/**
 * "Confirm it's you": signs the user in again, then carries on with what they were
 * doing. For actions the server refuses on an older sign-in (lib/auth/fresh-session.ts).
 *
 * Call `ask(again)` when one is refused and render `dialog`. A passkey confirms in
 * place and `again` runs at once; Google is a full-page trip that comes back to
 * `returnTo`, where the user repeats the step.
 */
export function useConfirmIdentity(returnTo: () => string) {
  const [pending, setPending] = useState<{ again: () => void } | null>(null);
  const ask = useCallback((again: () => void) => setPending({ again }), []);
  const close = useCallback(() => setPending(null), []);
  const dialog = pending ? (
    <ConfirmIdentityDialog
      returnTo={returnTo}
      onCancel={close}
      onConfirmed={() => {
        close();
        pending.again();
      }}
    />
  ) : null;
  return { ask, dialog };
}

function ConfirmIdentityDialog({
  returnTo,
  onConfirmed,
  onCancel,
}: {
  returnTo: () => string;
  onConfirmed: () => void;
  onCancel: () => void;
}) {
  const { data: session } = authClient.useSession();
  const passkeys = authClient.useListPasskeys();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasPasskey = (passkeys.data?.length ?? 0) > 0;
  // An account's address is Google's unless it is a passkey-only one.
  const hasGoogle = Boolean(session?.user?.emailVerified);

  async function withPasskey() {
    setBusy(true);
    setError(null);
    const before = session?.user?.id;
    try {
      const res = await authClient.signIn.passkey();
      if (res?.error) throw new Error("That didn't work. Please try again.");
      // A passkey for another account signs into that one: start over as them.
      const now = await authClient.getSession();
      if (now.data?.user?.id !== before) {
        window.location.assign("/");
        return;
      }
      onConfirmed();
    } catch (e) {
      const cancelled = e instanceof Error && /NotAllowed|Abort/.test(e.name);
      setError(cancelled ? "Cancelled. Please try again." : "That didn't work. Please try again.");
      setBusy(false);
    }
  }

  async function withGoogle() {
    setBusy(true);
    setError(null);
    const back = returnTo();
    if (session?.user) startConfirming(session.user.id);
    const res = await authClient.signIn
      .social({
        provider: "google",
        callbackURL: back,
        errorCallbackURL: back,
        loginHint: session?.user?.email,
      })
      .catch(() => null);
    // On success the browser is already on its way to Google.
    if (!res || res.error) {
      setError("That didn't work. Please try again.");
      setBusy(false);
    }
  }

  const withKey = hasPasskey || !hasGoogle;
  return (
    <Modal open onClose={onCancel} variant="confirm" labelledBy="confirm-identity-title">
      <Modal.Header title="Confirm it's you" id="confirm-identity-title" />
      <Modal.Body gap={10}>
        <div className="modal-confirm-message">
          You signed in more than a day ago. To keep your account safe, sign in again to continue.
        </div>
        {error && (
          <div role="alert" style={{ fontSize: 12.5, color: "var(--loss)" }}>
            {error}
          </div>
        )}
      </Modal.Body>
      {/* Two ways to confirm plus Cancel don't fit one row on a phone. */}
      <Modal.Footer className={withKey && hasGoogle ? "modal-footer--stack-end" : undefined}>
        <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        {hasGoogle && (
          <button
            type="button"
            className={withKey ? "btn ghost" : "btn primary"}
            onClick={withGoogle}
            disabled={busy}
            data-autofocus={withKey ? undefined : true}
          >
            <ProviderIcon id="google" size={16} />
            Use Google
          </button>
        )}
        {withKey && (
          <button
            type="button"
            className="btn primary"
            onClick={withPasskey}
            disabled={busy}
            data-autofocus
          >
            Use passkey
          </button>
        )}
      </Modal.Footer>
    </Modal>
  );
}
