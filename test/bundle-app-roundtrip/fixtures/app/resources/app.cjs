/* global Buffer, console, ipab, process */
const assert = require("node:assert/strict");

const expectedPayload =
  '{\n  "message": "Swarm Node roundtrip — exact UTF-8",\n  "values": [7, 11, 13]\n}\n';

(async () => {
  const argv = process.argv.slice(2);
  const business = argv.filter((arg) => arg !== "--no-open");
  assert.equal(business.length, 1, "expected one content CID");
  const inputCid = business[0];
  const inspect = await ipab.inspectBundle(inputCid);
  assert.equal(inspect.entry, "input.json");
  let bytes = Buffer.alloc(0);
  for await (const chunk of await ipab.readFile(inputCid, "input.json")) {
    bytes = Buffer.concat([bytes, Buffer.from(chunk)]);
  }
  assert.equal(bytes.toString("utf8"), expectedPayload);
  const input = JSON.parse(bytes.toString("utf8"));
  const result = {
    inputCid,
    message: input.message,
    sum: input.values.reduce((a, b) => a + b, 0),
    mode: "headless",
    browserOpened: false,
    argv,
  };
  await ipab.beginOpenSession(inputCid);
  const outputCid = await ipab.deriveBundle(inputCid, {
    "input.json": bytes,
  });
  await ipab.submitBundleResult(outputCid);
  console.log(JSON.stringify({ ...result, outputCid }));
})().catch((error) => {
  console.error(error);
  process.exitCode = 9;
});
