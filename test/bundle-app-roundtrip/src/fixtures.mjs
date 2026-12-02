import { appSchema } from "@ipab/cli/devtools";
import {
  encodeBundleCar,
  encodeSchemaCar,
  memoryTree,
} from "@ipab/bundle-builder";

export const contentType = {
  contentType: "application/json",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["message", "values"],
    properties: {
      message: { const: "Swarm Node roundtrip — exact UTF-8" },
      values: { type: "array", items: { type: "integer" }, minItems: 3 },
    },
  },
};
export const payload =
  '{"message":"Swarm Node roundtrip — exact UTF-8","values":[7,11,13]}\n';
export const manifest = {
  title: "Roundtrip calculation input",
  description: "Exact typed input for a real IPC-backed Node App.",
  entry: "input.json",
  type: ".bundle-type.yaml",
};
export const appSource = `
const assert = require("node:assert/strict");
(async()=>{
  const argv=process.argv.slice(2);
  const business=argv.filter(x=>x!=="--no-open");
  assert.equal(business.length,1,"expected one content CID");
  const inputCid=business[0];
  const inspect=await ipab.inspectBundle(inputCid);
  assert.equal(inspect.entry,"input.json");
  let bytes=Buffer.alloc(0);
  for await (const chunk of await ipab.readFile(inputCid,"input.json")) bytes=Buffer.concat([bytes,Buffer.from(chunk)]);
  assert.equal(bytes.toString("utf8"),${JSON.stringify(payload)});
  const input=JSON.parse(bytes.toString("utf8"));
  const result={inputCid,message:input.message,sum:input.values.reduce((a,b)=>a+b,0),mode:"headless",browserOpened:false,argv};
  await ipab.beginOpenSession(inputCid);
  const outputCid=await ipab.deriveBundle(inputCid,{"input.json":Buffer.from(JSON.stringify(input)+"\\n")});
  await ipab.submitBundleResult(outputCid);
  console.log(JSON.stringify({...result,outputCid}));
})().catch(error=>{console.error(error);process.exitCode=9;});
`;
const json = (/** @type {unknown} */ value) => JSON.stringify(value) + "\n";

/** @param {Record<string, string | Uint8Array>} files */
export async function bundle(files) {
  const car = await encodeBundleCar(
    memoryTree(
      new Map(
        Object.entries(files).map(([path, value]) => [
          path,
          typeof value === "string" ? Buffer.from(value) : value,
        ]),
      ),
    ),
  );
  try {
    return {
      cid: car.cid.toString(),
      base64: Buffer.from(
        await new Response(car.stream).arrayBuffer(),
      ).toString("base64"),
    };
  } finally {
    await car.close();
  }
}

export async function fixtures() {
  const schema = await encodeSchemaCar(contentType);
  let supported;
  try {
    supported = new Uint8Array(await new Response(schema.stream).arrayBuffer());
  } finally {
    await schema.close();
  }
  const content = await bundle({
    ".bundle.yaml": json(manifest),
    ".bundle-type.yaml": json(contentType),
    "input.json": payload,
  });
  const app = await bundle({
    ".bundle.yaml": json({
      title: "Roundtrip Node calculator",
      entry: "app.json",
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": json(appSchema),
    "app.json": json({
      name: "Roundtrip Node calculator",
      version: "1.0.0",
      description:
        "Reads exact Bundle bytes over IPC, calculates and submits a Bundle result without browser APIs.",
      entry: "resources/app.cjs",
      supportedSchemas: "resources/supported-schemas.car",
    }),
    "resources/app.cjs": appSource,
    "resources/supported-schemas.car": supported,
  });
  return { app, content, schemaCid: schema.cid.toString() };
}
