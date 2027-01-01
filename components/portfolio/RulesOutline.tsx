"use client";

// A target's rules as written: what it asks for, not how the holdings stand.

import { PrivateText } from "@/components/PrivateAmount";
import { usePortfolioNames, useSymbolLabels } from "@/lib/fetchers/portfolio";
import { rulesGlance, rulesOutline } from "@/lib/portfolio/rules-view";
import type { TargetRules } from "@/lib/portfolio/target-rules";

/** Every rule, under the same headings as the Target card. */
export function RulesOutline({ rules }: { rules: TargetRules }) {
  const portfolioName = usePortfolioNames();
  const { label } = useSymbolLabels();
  return (
    <div className="rule-outline">
      {rulesOutline(rules, { label, portfolioName }).map((s) => (
        <section key={s.key}>
          <div className="rule-head">{s.heading}</div>
          {s.lines?.map((l) => (
            <div key={l} className="rule-outline__line">
              {l}
            </div>
          ))}
          {s.rows.length > 0 && (
            <dl>
              {s.rows.map((r) => (
                <div key={r.key}>
                  <dt>{r.name}</dt>
                  <dd>
                    <PrivateText>{r.value}</PrivateText>
                    {r.lines.map((l) => (
                      <div key={l} className="rule-outline__line">
                        {l}
                      </div>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </section>
      ))}
    </div>
  );
}

/** The rules in one line, for a list. */
export function RulesGlance({ rules }: { rules: TargetRules }) {
  return <div className="rule-summary">{rulesGlance(rules)}</div>;
}
