const RECEIPT_PATTERN = /<!-- pr-review-agent:slack-handoff channel=(\S+) ts=(\d+\.\d+) state=(ready|outdated|closed) -->/u;

export interface SlackHandoffReceipt {
  channelId: string;
  messageTs: string;
  /** `closed` is final: the PR was merged or closed and the message already says so. */
  state: "ready" | "outdated" | "closed";
}

export function readSlackHandoffReceipt(text: string | null | undefined): SlackHandoffReceipt | null {
  const match = text?.match(RECEIPT_PATTERN);
  if (!match) return null;
  return { channelId: match[1]!, messageTs: match[2]!, state: match[3] as SlackHandoffReceipt["state"] };
}

export function withSlackHandoffReceipt(text: string | null | undefined, receipt: SlackHandoffReceipt): string {
  return [
    (text ?? "").replace(RECEIPT_PATTERN, "").trim(),
    `<!-- pr-review-agent:slack-handoff channel=${receipt.channelId} ts=${receipt.messageTs} state=${receipt.state} -->`,
  ].filter(Boolean).join("\n\n");
}
