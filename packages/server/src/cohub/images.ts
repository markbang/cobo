import { ImageCard, ProductId } from "@cobo/protocol";
import type { CohubClient } from "@neta-art/cohub";
import { z } from "zod";
import { supportsPrompt } from "../../../protocol/src/image-model";
import { fail } from "../errors";
import type { ImageRequest, Images } from "./types";
import { importImage } from "./image-import";

const billing = ImageCard.shape.billing.unwrap().strip();
const result = z.object({
  model: z.string(),
  output: z.array(z.looseObject({ type: z.enum(["text", "image"]) })),
  billing: z.unknown().optional(),
});
const payload = z.object({
  model: z.string(),
  count: z.literal(1).optional(),
  content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]),
});

export function imageService(
  client: CohubClient,
  space: ReturnType<CohubClient["space"]>,
  user: string,
): Images {
  const request = ({ model, prompt }: ImageRequest) => ({
    spaceId: space.id,
    model,
    content: [{ type: "text" as const, text: prompt }],
    count: 1,
  });
  return {
    async estimate(input, signal) {
      const { models } = await client.models.listMultimodal();
      const matches = models.filter((item) => item.model === input.model);
      const [model] = matches;
      if (matches.length !== 1 || model.hidden || !supportsPrompt(model, input.model, input.prompt))
        fail("unavailable");
      for (const [key, spec] of Object.entries(model.parameters ?? {})) {
        if (/^(n|count|num_images|num_outputs|batch_size)$/i.test(key) && spec.default !== 1)
          fail("unavailable");
      }
      const { amountUsd } = await client.generations.estimate(request(input), { signal });
      return z.number().nonnegative().parse(amountUsd);
    },
    async create(input) {
      const {
        taskType,
        status,
        taskRunId,
        taskRunIds = [taskRunId],
        effectiveCount = 1,
      } = await client.generations.create(request(input));
      if (
        taskType !== "generation" ||
        status !== "pending" ||
        effectiveCount !== 1 ||
        !Array.isArray(taskRunIds) ||
        taskRunIds.length !== 1 ||
        taskRunIds[0] !== taskRunId
      )
        fail("unavailable");
      return ProductId.parse(taskRunId);
    },
    async read(id, input, signal) {
      const { run } = await client.tasks.get(id, { signal });
      if (
        run.id !== id ||
        run.spaceId !== space.id ||
        run.userUuid !== user ||
        run.sessionId !== null ||
        run.turnId !== null ||
        run.taskType !== "generation"
      )
        fail("forbidden");
      if (run.status === "pending" || run.status === "running") return "pending";
      if (run.status === "failed") return "failed";
      if (run.status !== "completed") fail("unavailable");
      const data = z
        .union([z.object({ data: payload }).transform((item) => item.data), payload])
        .parse(run.payload);
      if (data.model !== input.model || data.content[0].text !== input.prompt) fail("forbidden");
      const completed = result.parse(run.result);
      if (completed.model !== input.model) fail("forbidden");
      const images = completed.output.filter((entry) => entry.type === "image");
      if (images.length !== 1) return "failed";
      return {
        billing: billing.safeParse(completed.billing).data,
        save: (dir) => importImage(space.files, dir, images[0], signal),
      };
    },
  };
}
