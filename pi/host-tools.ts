import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hostRequest, hostTimeSpec, readTextSpec } from "./broker-client.ts";

export default function (pi: ExtensionAPI) {
  pi.registerTool(
    defineTool({
      ...hostTimeSpec,
      label: "Host time",
      async execute(_id, _params, signal) {
        return {
          content: [
            { type: "text", text: await hostRequest("/v1/time", null, signal) },
          ],
          details: undefined,
        };
      },
    }),
  );
  pi.registerTool(
    defineTool({
      ...readTextSpec,
      label: "Read shared host text",
      async execute(_id, params, signal) {
        return {
          content: [
            {
              type: "text",
              text: await hostRequest("/v1/read-text", params, signal),
            },
          ],
          details: undefined,
        };
      },
    }),
  );
}
