export type CliChannelBootstrapErrorCode =
  | "CLI_CHANNEL_MISSING_CREDENTIALS"
  | "CLI_INVALID_CHANNEL_DEFAULT"
  | "CLI_CHANNEL_INIT_FAILED";

export class CliChannelBootstrapError extends Error {
  code: CliChannelBootstrapErrorCode;

  constructor(code: CliChannelBootstrapErrorCode, message: string) {
    super(message);
    this.name = "CliChannelBootstrapError";
    this.code = code;
  }
}
