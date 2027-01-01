"use client";

// A target's rules as written, one line each: what it asks for, not how the holdings stand.

import { PrivateText } from "@/components/PrivateAmount";
import { usePortfolioNames } from "@/lib/fetchers/portfolio";
import { describeRules } from "@/lib/portfolio/rules-text";
import type { TargetRules } from "@/lib/portfolio/target-rules";

export function RulesSummary({ rules, max }: { rules: TargetRules; max?: number }) {
  const name = usePortfolioNames();
  const lines = describeRules(rules, name);
  const shown = max ? lines.slice(0, max) : lines;
  return (
    <div className="rule-summary">
      {shown.map((l) => (
        <div key={l}>
          <PrivateText>{l}</PrivateText>
        </div>
      ))}
      {shown.length < lines.length && <div>and {lines.length - shown.length} more</div>}
    </div>
  );
}
