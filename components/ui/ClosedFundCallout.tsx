// ClosedFundCallout — the notice at the top of a closed fund's detail sheet and
// Position page: when and how it closed, what its value rests on, and (when the
// fund is held) a link to record the payout or switch. Styled by .status-callout.

import { Icon } from "@/components/Icon";
import { StatusCallout } from "@/components/ui/StatusCallout";
import { closureCallout } from "@/lib/portfolio/fund-closure";

export function ClosedFundCallout({
  onRecord,
  ...copy
}: Parameters<typeof closureCallout>[0] & {
  /** Opens the Record flow for the holding; omit when the fund isn't held. */
  onRecord?: () => void;
}) {
  const { title, body } = closureCallout(copy);
  return (
    <StatusCallout title={title} body={body}>
      {onRecord && (
        <button type="button" className="link-btn status-callout__action" onClick={onRecord}>
          Record payout or switch
          <Icon name="chevron-right" size={14} />
        </button>
      )}
    </StatusCallout>
  );
}
