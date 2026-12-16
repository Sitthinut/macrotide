// ClosedFundCallout — the notice at the top of a closed fund's detail sheet and
// Position page: when and how it closed, what its value rests on, and (when the
// fund is held) a link to record the payout or switch. Styled by .status-callout.

import { useId } from "react";
import { Icon } from "@/components/Icon";
import { closureCallout } from "@/lib/portfolio/fund-closure";

export function ClosedFundCallout({
  onRecord,
  ...copy
}: Parameters<typeof closureCallout>[0] & {
  /** Opens the Record flow for the holding; omit when the fund isn't held. */
  onRecord?: () => void;
}) {
  const titleId = useId();
  const { title, body } = closureCallout(copy);
  return (
    <div className="status-callout" role="note" aria-labelledby={titleId}>
      <span className="status-callout__icon" aria-hidden="true">
        <Icon name="info" size={16} />
      </span>
      <div>
        <p id={titleId} className="status-callout__title">
          {title}
        </p>
        <p className="status-callout__body">{body}</p>
        {onRecord && (
          <button type="button" className="link-btn status-callout__action" onClick={onRecord}>
            Record payout or switch
            <Icon name="chevron-right" size={14} />
          </button>
        )}
      </div>
    </div>
  );
}
