import {
  ImageContentSchema,
  type CallToolResult,
  type ImageContent,
} from "../src/index.js";
import { z } from "zod";

export const pixel: ImageContent = {
  type: "image",
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  annotations: { audience: ["user"], priority: 0.5 },
  _meta: { "example/image": "original" },
};

export const imageInput = z
  .object({
    image: ImageContentSchema,
    title: z.string(),
  })
  .strict();

export function imageResult(image: ImageContent = pixel): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: "Preview",
        annotations: { audience: ["assistant"] },
      },
      image,
      { type: "text", text: "End", _meta: { "example/block": 1 } },
      {
        type: "resource_link",
        uri: "https://example.com/image",
        name: "Original",
      },
    ],
    structuredContent: {
      model: "business-only",
      meta: {},
      result: { content: "ordinary" },
      sessionId: "not-routing",
    },
    isError: false,
    _meta: { "example/result": { trace: 1 } },
  };
}
