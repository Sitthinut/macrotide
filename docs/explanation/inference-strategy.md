# Inference strategy — reading screenshots

*Last updated: 2026-12-31*

Macrotide calls a model for one thing: turning a screenshot of a broker app into rows
the user checks before saving. Everything else it shows is calculated in code, and
reasoning about it is left to the user's own agents
([product direction](./product-direction.md#macrotide-calculates-agents-reason)). This
page is the verdict on which model reads screenshots and what bounds the cost.

## The rules

- **Extraction, not judgment.** The model transcribes what is printed. Units, average
  cost and dates it can't read are derived from the ledger's own rules or left for the
  user to fill in, never guessed ([lib/portfolio/ocr.ts](../../lib/portfolio/ocr.ts),
  [derive-rows.ts](../../lib/portfolio/derive-rows.ts)).
- **Reviewed before saved.** Rows land in the same editable list as typed ones.
- **One model for every user.** A read is short and bounded, so it isn't tiered; the
  tier sets only the daily allowance.
- **Bounded before it is called.** Sign-in, the user's daily token and optional cost
  caps, a limit on how many reads run at once and a process-wide ceiling all come
  before the picture is sent
  ([auth-and-providers.md](../reference/auth-and-providers.md#ai-provider--openrouter)).

## The model (2026-06-16 sweep)

`OCR_MODELS` defaults to **`google/gemini-2.5-flash-lite`**, falling back to
**`google/gemini-3.1-flash-lite`**. Measured by
[`scripts/eval/ocr.ts`](../../scripts/eval/ocr.ts) against **real broker screenshots**
(run locally via `EVAL_OCR_DIR`; such captures are personal data and are never
committed) plus committed synthetic fixtures. $/Mtok is list price; worst-case is the
lowest per-field score across the synthetic degradation tier.

| Model | Real shots | Worst-case | Halluc | $/Mtok | |
|---|---|---|---|---|---|
| **gemini-2.5-flash-lite** | 100% | 90% | 0 | $0.10/$0.40 | cheapest + fastest ← primary |
| **gemini-3.1-flash-lite** | 100% | **95%** | 0 | $0.25/$1.50 | current-gen ← fallback (survives EOL) |
| gemini-2.5-flash | 100% | 100% | 0 | $0.30/$2.50 | prior default; robust but pricier |
| x-ai/grok-4.3 | **7/8** | — | **1** | $1.25/$2.50 | only one to err on real data + slowest → NOT for vision |

**Why this pair:** both flawless and zero-hallucination on real captures;
flash-lite is the cheapest/fastest floor; **3.1-flash-lite is genuinely
current-gen, so the fallback *is* the EOL guarantee** (it auto-takes-over when the
2.5 family dies, and on any provider hiccup) and is marginally more robust on
extreme degradation. grok reads holdings but errs more on real data at 2–3× the
latency / 4× input cost. **Caveat:** synthetic vector fixtures can't reproduce the
photographic degradation that separates models — the real-screenshot run is the
load-bearing evidence; the committed synthetic set is a regression net.

**Rejected or optional candidates.** OCR specialists lost to general Gemini Flash
vision: a China-hosted OCR model is a privacy no-go for financial screenshots
(and had no live endpoint on OpenRouter), and Mistral OCR hallucinated financial
digits head-to-head. Typhoon OCR (Thai-native, tuned for Thai financial
documents) remains an optional cross-check or a zero-egress self-hosted option.
**The free chain can't do vision:** `openrouter/free` errors on image input, and
`:free` vision models require the provider's train-on-your-data opt-in, which
financial data rules out. That's why screenshots are read by a cheap paid
model for every tier, bounded by the caps.

Re-run the eval on a trigger (a new model, a price or deprecation change, a prompt
change), and test every model in a chain, not just the primary: a dead fallback stays
invisible until the day it's needed.
