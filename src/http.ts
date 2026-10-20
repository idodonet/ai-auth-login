// The packaged Go transport decodes every compression format used by CLIProxyAPI.
export const compression = "gzip, deflate, br, zstd";

/** Release a response that a control-plane operation will not return or read. */
export async function discardResponse(response: Response): Promise<void> {
  if (response.body && !response.body.locked) await response.body.cancel().catch(() => {});
}
