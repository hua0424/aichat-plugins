import type { HostAdapter } from "@aiclaw/host-adapter-sdk";

export const adapter: HostAdapter = {
  spiVersion: 1,
  id: "example.echo",
  frameworks: [{ id: "echo", capabilities: ["textDelta"] }],
  async probe(config) {
    if (config.address.adapterId !== "example.echo" ||
        config.address.frameworkId !== "echo" ||
        config.model !== "echo" || config.persona) {
      return { ok: false, reason: "unsupported echo configuration" };
    }
    return { ok: true, nativeVersion: "1.0.0", installationId: "in-process",
      capabilities: ["textDelta"] };
  },
  async open(_config, _probe, target) {
    if (target.kind !== "create") throw new Error("echo has no saved session");
    let closed = false;
    return {
      capabilities: ["textDelta"],
      async run(key, input, emit) {
        if (closed || input.images.length !== 0) {
          throw new Error("echo requires an open text-only session");
        }
        emit({ seq: 1, kind: "text_delta", messageId: "echo", text: input.text });
        return { kind: "completed", text: input.text,
          evidence: { ref: JSON.stringify([key.executionId, key.attempt]) } };
      },
      async cancel() { return "not_active"; },
      async close() { closed = true; },
    };
  },
};
