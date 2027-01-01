export class MainSessionFault extends Error {
  constructor(
    readonly reason: "missing" | "archived" | "corrupt" | "overflow",
    readonly retrySafe = false,
  ) {
    super("Native session unavailable");
  }
}
