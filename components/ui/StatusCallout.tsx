// StatusCallout — the amber notice (.status-callout) that asks the reader to act on a
// status: an info icon, a bold title and a body line, with an optional action below.

import { type ReactNode, useId } from "react";
import { Icon } from "@/components/Icon";

export function StatusCallout({
  title,
  body,
  live,
  children,
}: {
  title: string;
  body: string;
  /** Announce changes to the body (it changes while the notice stays). */
  live?: boolean;
  /** Controls under the body, such as a link button. */
  children?: ReactNode;
}) {
  const titleId = useId();
  return (
    <div className="status-callout" role="note" aria-labelledby={titleId}>
      <span className="status-callout__icon" aria-hidden="true">
        <Icon name="info" size={16} />
      </span>
      <div>
        <p id={titleId} className="status-callout__title">
          {title}
        </p>
        <p className="status-callout__body" aria-live={live ? "polite" : undefined}>
          {body}
        </p>
        {children}
      </div>
    </div>
  );
}
