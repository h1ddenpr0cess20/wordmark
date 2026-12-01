# Context Window & History

Every request resends the conversation. These pieces keep that bounded.

## History budget

**Settings → Model → History token budget** caps how much conversation history a request carries. By default it is 16k tokens for local and custom servers and 64k for hosted providers; `0` means no limit. Tokens are estimated at about 4 characters per token for alphabetic text and about one token per CJK, kana, Hangul, or full-width character.

The budget covers history only. The developer message (system prompt, tool descriptions, memories, skills, run instructions) and retrieved document passages come on top. Images are not counted.

## Windowing

When the history exceeds the budget, the oldest messages are left out of the request (`windowMessagesByTokenBudget`). The latest message is always sent. When a compacted summary exists, its size is subtracted from the budget first (`historyWindowBudget`), since it rides in the developer message.

## Compaction

Compaction folds older turns into a running summary instead of dropping them. Trigger it with the archive button by the composer, or turn on **Auto-Compact History** (turning on autonomous work turns it on too).

- **When:** auto-compaction runs before a send once the history (summary plus uncompacted turns) reaches 85% of the budget. That is also when the meter turns amber. It fires before windowing would start dropping turns, not after.
- **What:** everything except the most recent turns. Recent turns, up to about 35% of the budget and always at least the latest exchange, keep being sent verbatim, so a reply like "use the second option" still has the message it refers to. A manual compaction with nothing older folds the latest exchange too; an automatic one never does.
- **How:** the summary is rewritten from the previous summary plus the turns being folded. A fold bigger than about half the budget is summarized in several passes, and a single huge message is clipped, so the summarizer never needs more context than a normal turn. Each pass is saved as it completes; if one fails, what was already folded stays folded.

The summary is injected into the developer message as background, framed so that plans or instructions it mentions read as history rather than standing orders.

## Response chaining

When the previous assistant reply generated images, the next request chains onto it with `previous_response_id`, so the model can keep working on the image. The provider then replays everything that response already saw, so the request carries only the messages after it. Chaining only happens with the provider that produced the reply. If the stored response has expired, the request is retried once with the full history.

## Code

| Area | File |
| --- | --- |
| Token estimate, windowing | [`services/api/tokenBudget.ts`](../src/ts/services/api/tokenBudget.ts) |
| Compaction logic (split, chunk, prompts) | [`services/api/compaction.ts`](../src/ts/services/api/compaction.ts) |
| Compaction run, meter, auto-trigger | [`components/compaction.ts`](../src/ts/components/compaction.ts) |
| Chaining, request assembly | [`services/api/requestClient.ts`](../src/ts/services/api/requestClient.ts) |
