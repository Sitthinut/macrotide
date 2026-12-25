"use client";

import { useEffect, useState } from "react";
import { Modal } from "@/components/Modal";
import { NO_ROOM_EVENT } from "@/lib/fetchers/write";

/** Says why something wasn't saved when there is no room for it. Opens itself. */
export function NoRoomDialog() {
  const [message, setMessage] = useState("");
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const show = (e: Event) => {
      setMessage((e as CustomEvent<string>).detail);
      setOpen(true);
    };
    window.addEventListener(NO_ROOM_EVENT, show);
    return () => window.removeEventListener(NO_ROOM_EVENT, show);
  }, []);
  const close = () => setOpen(false);
  return (
    <Modal open={open} onClose={close} variant="confirm" labelledBy="no-room-title">
      <Modal.Header title="This wasn't saved" id="no-room-title" />
      <Modal.Body>
        <div className="modal-confirm-message">{message}</div>
      </Modal.Body>
      <Modal.Footer>
        <button type="button" className="btn primary" onClick={close} data-autofocus>
          OK
        </button>
      </Modal.Footer>
    </Modal>
  );
}
