export type CliCall = {
  action: string;
  payload: Record<string, unknown>;
  deliveryKey: string;
  turnId: string;
  sessionId: string;
  source: "turn" | "hook";
  prompt: string;
};
